"""Windowless, on-demand desktop entry. Never create or replace the real database."""
from __future__ import annotations

import http.client
import importlib
import json
import logging
import logging.handlers
import msvcrt
import os
import sys
import time
import webbrowser
from contextlib import contextmanager
from pathlib import Path

BASE = Path(__file__).resolve().parent


class LaunchError(Exception):
    pass


def probe_service(base, port=8766, timeout=1.0):
    """No proxies or redirects; only reuse this app AND this exact database."""
    expected = (Path(base).resolve() / 'data' / 'flow.sqlite3').resolve()
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=timeout)
    try:
        def get(path):
            connection.request('GET', path)
            response = connection.getresponse()
            if response.status != 200:
                raise LaunchError(f'本机端口 {port} 返回异常，不能复用其他程序。')
            raw = response.read(64 * 1024 * 1024 + 1)
            if len(raw) > 64 * 1024 * 1024:
                raise LaunchError('本地服务响应过大，请检查运行日志。')
            try:
                return json.loads(raw)
            except (ValueError, UnicodeError) as exc:
                raise LaunchError('本机端口不是有效的平台服务，请检查端口占用。') from exc

        health = get('/api/health')
        if not isinstance(health, dict) or health.get('app') != 'telecom-flow':
            raise LaunchError(f'端口 {port} 被其他程序占用；不会打开或修改其他数据。')
        boot = get('/api/bootstrap')
        meta = boot.get('meta') if isinstance(boot, dict) else None
        location = meta.get('db_path') if isinstance(meta, dict) else None
        try:
            matches = (isinstance(location, str) and bool(location) and '\x00' not in location
                       and Path(location).is_absolute() and Path(location).resolve() == expected)
        except (ValueError, OSError) as exc:
            raise LaunchError('运行中的平台返回了无效数据库路径，已停止启动。') from exc
        if not matches:
            raise LaunchError('运行中的平台使用了不同数据库；为保护数据，已停止本次启动。')
        return True
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()


@contextmanager
def startup_gate(base):
    """OS-released byte lock; a stale lock FILE never prevents a later launch."""
    handle = (Path(base) / 'data' / 'background-start.lock').open('a+b')
    acquired = False
    try:
        handle.seek(0, 2)
        if handle.tell() == 0:
            handle.write(b'\0')
            handle.flush()
        handle.seek(0)
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            acquired = True
        except OSError:
            pass
        yield acquired
    finally:
        if acquired:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
        handle.close()


def wait_for_service(base, port=8766, timeout=20.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if probe_service(base, port):
            return
        time.sleep(0.2)
    raise LaunchError('平台仍在启动或后台服务未响应，请稍后重试。不会重复启动服务。')


@contextmanager
def background_logs(base):
    folder = Path(base) / 'data' / 'logs'
    folder.mkdir(exist_ok=True)
    root = logging.getLogger()
    previous_handlers, previous_level = root.handlers[:], root.level
    previous_out, previous_err = sys.stdout, sys.stderr
    handler = logging.handlers.RotatingFileHandler(
        folder / 'platform.log', maxBytes=2 * 1024 * 1024, backupCount=3, encoding='utf-8')
    handler.setFormatter(logging.Formatter('%(asctime)s %(levelname)s %(message)s'))
    console = (folder / 'platform-console.log').open('a', encoding='utf-8', buffering=1)
    try:
        root.handlers = [handler]
        root.setLevel(logging.INFO)
        sys.stdout = sys.stderr = console
        yield
    finally:
        sys.stdout, sys.stderr = previous_out, previous_err
        root.handlers, root.level = previous_handlers, previous_level
        handler.close()
        console.close()


def _run_server(base, port):
    # A pythonw GUI process owns the server directly: no console or parent worker.
    with background_logs(base):
        logging.info('Windowless platform starting; pid=%s; base=%s', os.getpid(), base)
        sys.path.insert(0, str(base))
        previous_argv = sys.argv[:]
        try:
            app = importlib.import_module('app')
            if Path(app.__file__).resolve() != Path(base) / 'app.py':
                raise LaunchError('平台程序位置不匹配，已停止启动。')
            sys.argv = [str(Path(base) / 'app.py'), '--port', str(port),
                        '--data-dir', str(Path(base) / 'data'), '--open']
            result = app.main()
            if result not in (None, 0):
                raise LaunchError('后台启动失败，请检查 data\\logs 中的运行日志和端口占用。')
            return 0
        except Exception:
            logging.exception('Windowless platform failed')
            raise
        finally:
            sys.argv = previous_argv
            sys.path.pop(0)


def launch(base, port=8766, open_browser=None, run_server=None):
    base = Path(base).resolve()
    if not (base / 'app.py').is_file():
        raise LaunchError('找不到原平台程序，请勿只移动快捷方式或启动文件。')
    if not (base / 'data' / 'flow.sqlite3').is_file():
        raise LaunchError('找不到原数据库；为避免误建空平台，本次没有创建新数据库。')
    open_browser = open_browser or webbrowser.open
    run_server = run_server or _run_server
    url = f'http://127.0.0.1:{port}'
    if probe_service(base, port):
        open_browser(url)
        return 0
    with startup_gate(base) as acquired:
        if not acquired:
            wait_for_service(base, port)
            open_browser(url)
            return 0
        # Another launch may have become healthy while we acquired the lock.
        if probe_service(base, port):
            open_browser(url)
            return 0
        return run_server(base, port)


def notify_error(message):
    import ctypes
    ctypes.windll.user32.MessageBoxW(
        0, str(message) + '\n\n原有业务数据不会被清空。', '通信工程流程管理平台', 0x10)


def main():
    try:
        return launch(BASE)
    except Exception as exc:
        notify_error(str(exc) + '\n\n如需排查，请查看程序目录 data\\logs。')
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
