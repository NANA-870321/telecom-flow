"""Offline, single-user telecom workflow preview. No third-party packages required."""
from __future__ import annotations

import argparse
import base64
import binascii
import json
import logging
import mimetypes
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote, unquote, urlsplit
from urllib.request import urlopen
import webbrowser

from storage import ConflictError, Store, ValidationError

APP_DIR = Path(__file__).resolve().parent
MAX_JSON_BYTES = 15 * 1024 * 1024
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
ID = r"[A-Za-z0-9_-]{1,100}"
LOG = logging.getLogger("telecom-flow")


class RequestError(Exception):
    def __init__(self, status: int, message: str):
        self.status = status
        self.message = message
        super().__init__(message)


class LocalServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False

    def server_bind(self):
        # Windows SO_REUSEADDR otherwise lets two instances share one listening port.
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def __init__(self, address, store: Store, static_dir: Path | None = None):
        if address[0] != "127.0.0.1":
            raise ValueError("This preview only binds to 127.0.0.1")
        self.store = store
        self.static_dir = static_dir or APP_DIR / "static"
        self.token = secrets.token_urlsafe(32)
        super().__init__(address, Handler)
        port = self.server_address[1]
        self.allowed_hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        self.allowed_origins = {f"http://{host}" for host in self.allowed_hosts}


class Handler(BaseHTTPRequestHandler):
    server_version = "TelecomFlow/0.2"
    sys_version = ""

    def log_message(self, fmt, *args):
        LOG.info("%s %s", self.client_address[0], fmt % args)

    def _headers(self, status, content_type="application/json; charset=utf-8", size=None, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'")
        if size is not None:
            self.send_header("Content-Length", str(size))
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()

    def _json(self, status, value):
        data = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self._headers(status, size=len(data))
        self.wfile.write(data)

    def _validate_host(self):
        if self.headers.get("Host", "").lower() not in self.server.allowed_hosts:
            raise RequestError(403, "本地服务地址不正确，请使用启动入口打开。")

    def _validate_write(self, require_json=True):
        self._validate_host()
        origin = self.headers.get("Origin")
        if origin and origin not in self.server.allowed_origins:
            raise RequestError(403, "已拒绝来自其他网页的本地写入请求。")
        if self.headers.get("Sec-Fetch-Site") == "cross-site":
            raise RequestError(403, "已拒绝跨站写入。")
        supplied = self.headers.get("X-Local-Token", "")
        if not secrets.compare_digest(supplied, self.server.token):
            raise RequestError(403, "本地页面连接已更新，请刷新页面重试。")
        if require_json:
            content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
            if content_type != "application/json":
                raise RequestError(415, "请使用JSON格式保存数据。")

    def _read_json(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise RequestError(400, "请求长度无效。")
        if size < 0 or size > MAX_JSON_BYTES:
            raise RequestError(413, "文件或内容过大，单份附件最多10MB。")
        try:
            body = json.loads(self.rfile.read(size).decode("utf-8")) if size else {}
        except (UnicodeError, json.JSONDecodeError):
            raise RequestError(400, "内容格式无效，尚未保存。")
        if not isinstance(body, dict):
            raise RequestError(400, "保存内容必须是一个对象。")
        return body

    def _delete_sites(self, site_ids):
        store = self.server.store
        # Validation happens before backup: a rejected delete leaves no artifact.
        checked = store.check_delete_sites(site_ids)
        backup = store.backup()
        result = store.delete_sites(checked)
        return self._json(200, {"backup": backup["path"], **result})

    def _delete_documents(self, doc_ids):
        store = self.server.store
        checked = store.check_delete_documents(doc_ids)
        backup = store.backup()
        result = store.delete_documents(checked)
        return self._json(200, {"backup": backup["path"], **result})

    def _dispatch(self, method):
        self._validate_host()
        path = unquote(urlsplit(self.path).path)
        if method == "GET":
            if path == "/api/health":
                return self._json(200, {"ok": True, "app": "telecom-flow", "version": "0.2.0"})
            if path.startswith("/api/") and self.headers.get("Sec-Fetch-Site") == "cross-site":
                raise RequestError(403, "请从本地程序界面读取数据。")
            if path == "/api/bootstrap":
                value = self.server.store.bootstrap()
                value["token"] = self.server.token
                return self._json(200, value)
            if path == "/api/materials/bootstrap":
                return self._json(200, self.server.store.materials_bootstrap())
            if path == "/api/materials/specs":
                return self._json(200, {"specs": self.server.store.list_material_specs()})
            if path == "/api/materials/history":
                return self._json(200, self.server.store.materials_history())
            if path == "/api/materials/export":
                data = self.server.store.export_materials_csv().encode("utf-8")
                self._headers(200, "text/csv; charset=utf-8", len(data), {"Content-Disposition": "attachment; filename=materials-export.csv"})
                return self.wfile.write(data)
            material = re.fullmatch(rf"/api/materials/documents/({ID})", path)
            if material:
                return self._json(200, {"document": self.server.store.get_material_document(material.group(1))})
            material_site = re.fullmatch(rf"/api/materials/sites/({ID})", path)
            if material_site:
                return self._json(200, self.server.store.material_site_summary(material_site.group(1)))
            if path == "/api/summary":
                return self._json(200, self.server.store.summary())
            if path == "/api/export":
                csv_text = self.server.store.export_csv()
                data = (csv_text if csv_text.startswith("\ufeff") else "\ufeff" + csv_text).encode("utf-8")
                self._headers(200, "text/csv; charset=utf-8", len(data), {"Content-Disposition": "attachment; filename=telecom-flow-export.csv"})
                return self.wfile.write(data)
            attachment = re.fullmatch(rf"/api/attachments/({ID})", path)
            if attachment:
                info = self.server.store.get_attachment(attachment.group(1))
                file_path = Path(info["path"]).resolve()
                attachment_root = (self.server.store.data_dir / "attachments").resolve()
                if not file_path.is_relative_to(attachment_root) or not file_path.is_file():
                    raise RequestError(404, "附件文件不存在。")
                data = file_path.read_bytes()
                name = str(info.get("filename", info.get("name", "attachment")))
                disposition = "attachment; filename=attachment; filename*=UTF-8''" + quote(name, safe="")
                self._headers(200, "application/octet-stream", len(data), {"Content-Disposition": disposition})
                return self.wfile.write(data)
            site = re.fullmatch(rf"/api/sites/({ID})", path)
            if site:
                return self._json(200, {"site": self.server.store.get_site(site.group(1))})
            if path == "/favicon.ico":
                self._headers(204, "image/x-icon", 0)
                return
            static = {"/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/styles.css": "styles.css", "/static/app.js": "app.js", "/static/styles.css": "styles.css", "/favicon.svg": "favicon.svg", "/materials.js": "materials.js", "/static/materials.js": "materials.js"}
            if path in static:
                file_path = self.server.static_dir / static[path]
                if not file_path.is_file():
                    raise RequestError(404, "界面文件尚未就绪。")
                data = file_path.read_bytes()
                mime = {".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml"}.get(file_path.suffix, "application/octet-stream")
                self._headers(200, mime + "; charset=utf-8", len(data))
                return self.wfile.write(data)
            raise RequestError(404, "未找到对应内容。")

        if method == "DELETE":
            # No request body is required; the local token still guards writes.
            self._validate_write(require_json=False)
            material_spec = re.fullmatch(rf"/api/materials/specs/({ID})", path)
            if material_spec:
                return self._json(200, self.server.store.delete_material_spec(
                    material_spec.group(1)))
            material = re.fullmatch(rf"/api/materials/documents/({ID})", path)
            if material:
                return self._delete_documents([material.group(1)])
            site = re.fullmatch(rf"/api/sites/({ID})", path)
            if site:
                return self._delete_sites([site.group(1)])
            raise RequestError(404, "未找到对应操作。")
        self._validate_write()
        body = self._read_json()
        if method == "POST":
            if path == "/api/materials/documents":
                return self._json(201, {"document": self.server.store.create_material_document(body)})
            if path == "/api/materials/specs":
                return self._json(201, {"spec": self.server.store.create_material_spec(body)})
            if path == "/api/materials/import-legacy":
                return self._json(200, self.server.store.import_materials_legacy(body))
            if path == "/api/materials/documents/delete-batch":
                self.server.store._validate_keys(body, {"ids"})
                return self._delete_documents(body.get("ids"))
            if path == "/api/sites/delete-batch":
                self.server.store._validate_keys(body, {"ids"})
                return self._delete_sites(body.get("ids"))
            material_link = re.fullmatch(rf"/api/materials/documents/({ID})/(links|unlink)", path)
            if material_link:
                self.server.store._validate_keys(body, {"related_id"})
                action = (self.server.store.link_material_documents if material_link.group(2) == "links"
                          else self.server.store.unlink_material_documents)
                return self._json(200, {"document": action(material_link.group(1), body.get("related_id"))})
            if path == "/api/sites":
                return self._json(201, {"site": self.server.store.create_site(body)})
            if path == "/api/projects":
                return self._json(201, {"project": self.server.store.create_project(body)})
            if path == "/api/backup":
                return self._json(200, self.server.store.backup())
            match = re.fullmatch(rf"/api/sites/({ID})/attachments", path)
            if match:
                if not isinstance(body.get("filename"), str) or not isinstance(body.get("content_base64"), str):
                    raise RequestError(400, "缺少附件名称或内容。")
                try:
                    content = base64.b64decode(body["content_base64"], validate=True)
                except (ValueError, binascii.Error):
                    raise RequestError(400, "附件内容格式错误。")
                if not content or len(content) > MAX_ATTACHMENT_BYTES:
                    raise RequestError(413, "附件不能为空，且不能超过10MB。")
                info = self.server.store.add_attachment(match.group(1), body.get("node_id", ""), body["filename"], content)
                # Never expose filesystem Paths in JSON attachment metadata.
                safe_info = {k: v for k, v in info.items() if k != "path"}
                return self._json(201, {"attachment": safe_info})
        if method == "PATCH":
            material = re.fullmatch(rf"/api/materials/documents/({ID})", path)
            if material:
                return self._json(200, {"document": self.server.store.update_material_document(material.group(1), body)})
            material_spec = re.fullmatch(rf"/api/materials/specs/({ID})", path)
            if material_spec:
                return self._json(200, {"spec": self.server.store.update_material_spec(
                    material_spec.group(1), body)})
            match = re.fullmatch(rf"/api/sites/({ID})", path)
            if match:
                return self._json(200, {"site": self.server.store.update_site(match.group(1), body)})
        raise RequestError(404, "未找到对应操作。")

    def _run(self, method):
        try:
            self._dispatch(method)
        except RequestError as exc:
            self._json(exc.status, {"error": exc.message})
        except ConflictError as exc:
            value = {"error": str(exc)}
            if exc.current_version is not None:
                value["current_version"] = exc.current_version
            self._json(409, value)
        except ValidationError as exc:
            self._json(400, {"error": str(exc)})
        except sqlite3.Error as exc:
            code = getattr(exc, "sqlite_errorcode", 0) & 0xff
            if code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
                self._json(503, {"error": "数据库正忙，当前修改未保存，请稍后重试。"})
            else:
                LOG.exception("Local database request failed")
                self._json(500, {"error": "本地读取或保存失败，当前修改未确认保存，请重试并检查数据目录。"})
        except KeyError:
            self._json(404, {"error": "这条记录不存在，请刷新页面。"})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            LOG.exception("Local request failed")
            self._json(500, {"error": "本地读取或保存失败，当前修改未确认保存，请重试并检查数据目录。"})

    def do_GET(self):
        self._run("GET")

    def do_POST(self):
        self._run("POST")

    def do_PATCH(self):
        self._run("PATCH")

    def do_DELETE(self):
        self._run("DELETE")

    def do_OPTIONS(self):
        self._json(403, {"error": "不允许跨站访问本地程序。"})


def main():
    parser = argparse.ArgumentParser(description="Local offline telecom workflow")
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--data-dir", type=Path, default=APP_DIR / "data")
    parser.add_argument("--open", action="store_true", dest="open_browser")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("port must be between 1 and 65535")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    store = Store(args.data_dir.resolve(), APP_DIR / "seed")
    try:
        server = LocalServer(("127.0.0.1", args.port), store)
    except OSError as exc:
        # A second double-click should reopen this app, never reuse a different database.
        existing_url = f"http://127.0.0.1:{args.port}"
        try:
            with urlopen(existing_url + "/api/health", timeout=2) as response:
                health = json.load(response)
            if health.get("app") == "telecom-flow":
                with urlopen(existing_url + "/api/bootstrap", timeout=3) as response:
                    existing = json.load(response)
                existing_path = Path(existing.get("meta", {}).get("db_path", "")).resolve()
                if existing_path == store.db_path:
                    print(f"Local workflow is already running: {existing_url}", flush=True)
                    if args.open_browser:
                        webbrowser.open(existing_url)
                    return 0
        except (OSError, ValueError, TypeError):
            pass
        print(f"Local port {args.port} is already in use. Close the previous instance or use --port 8767.\n{exc}", file=sys.stderr)
        return 1
    url = f"http://127.0.0.1:{server.server_address[1]}"
    print(f"TELECOM_FLOW_READY {url}\nLocal database: {store.db_path}", flush=True)
    if args.open_browser:
        webbrowser.open(url)
    try:
        server.serve_forever(poll_interval=0.3)
    except KeyboardInterrupt:
        print("Stopping local workflow. Saved data remains on disk.", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
