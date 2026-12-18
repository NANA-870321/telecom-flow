"""Offline, single-user telecom workflow preview. No third-party packages required."""
from __future__ import annotations

import argparse
import base64
import binascii
import io
import json
import logging
import mimetypes
from datetime import date, datetime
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
MAX_IMPORT_BYTES = 5 * 1024 * 1024
XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
SITE_IMPORT_FILENAME = "站点导入模板.xlsx"
SITE_IMPORT_HEADERS = ("站点工程名称*", "来源编码", "项目归属（项目名称）", "工程类型", "档案备注")
SITE_IMPORT_EXAMPLE = ("示例-示例站点（本行可删除，请勿导入）", "示例编码001", "", "基站",
                       "示例数据，导入前请删除本行")
SITE_IMPORT_GUIDE = (
    "1. 必填项：站点工程名称* 必填（最多 500 字符）；其余列均可选。",
    "2. 来源编码：可选（最多 200 字符）；与站点工程名称一起用于判断是否重复。",
    "3. 项目归属（项目名称）：必须与系统中已有项目名称完全一致（仅忽略首尾/内部多余空格和大小写）；"
    "留空表示不归属项目；名称不存在或对应多个项目时该行导入失败。",
    "4. 工程类型：可选（最多 100 字符）。",
    "5. 档案备注：可选（最多 2000 字符）。",
    "6. 重复跳过：站点工程名称与来源编码都相同的记录（与现有站点相同或本批内重复）会被跳过，"
    "不会覆盖或重复创建已有站点。",
    "7. 示例行：第 2 行以“示例-”开头，仅作格式示范，导入前请删除；以“示例-”开头的数据行不会导入。",
    "8. 单次最多导入 500 个数据行；空行会自动忽略。",
    "9. 请勿修改表头顺序：导入按列位置读取（A 列站点工程名称 … E 列档案备注）。",
)
ID = r"[A-Za-z0-9_-]{1,100}"
LOG = logging.getLogger("telecom-flow")


class RequestError(Exception):
    def __init__(self, status: int, message: str):
        self.status = status
        self.message = message
        super().__init__(message)


def _openpyxl(load=True):
    """Import openpyxl only for template/import requests, never at startup."""
    try:
        if load:
            from openpyxl import load_workbook
            return load_workbook
        from openpyxl import Workbook
        return Workbook
    except ImportError as exc:
        raise RequestError(500, "当前环境缺少 Excel 组件，无法处理批量导入。") from exc


def _site_import_template():
    """Build the downloadable .xlsx template in memory."""
    workbook = _openpyxl(load=False)()
    from openpyxl.styles import Alignment, Font, PatternFill

    sheet = workbook.active
    sheet.title = "Sheet1"
    sheet.append(list(SITE_IMPORT_HEADERS))
    for cell in sheet[1]:
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="DDEBF7")
        cell.alignment = Alignment(horizontal="center", vertical="center")
    sheet.append(list(SITE_IMPORT_EXAMPLE))
    sheet.row_dimensions[2].height = 22
    for column, width in zip("ABCDE", (34, 20, 34, 16, 48)):
        sheet.column_dimensions[column].width = width
    sheet.freeze_panes = "A2"
    sheet.auto_filter.ref = "A1:E1"

    guide = workbook.create_sheet("填写说明")
    guide.column_dimensions["A"].width = 120
    title = guide.cell(row=1, column=1, value="站点批量导入填写说明")
    title.font = Font(bold=True, size=13)
    for offset, line in enumerate(SITE_IMPORT_GUIDE, start=3):
        cell = guide.cell(row=offset, column=1, value=line)
        cell.alignment = Alignment(wrap_text=True, vertical="top")
        guide.row_dimensions[offset].height = 34
    stream = io.BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def _cell_text(value):
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, bool):
        return "是" if value else "否"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return str(value)


def _read_site_import_rows(data):
    """Read the first worksheet into logical import rows plus sheet line numbers."""
    load_workbook = _openpyxl()
    if not data:
        raise RequestError(400, "无法读取 Excel 文件")
    try:
        workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    except Exception:
        raise RequestError(400, "无法读取 Excel 文件") from None
    try:
        if not workbook.worksheets:
            raise RequestError(400, "无法读取 Excel 文件")
        sheet = workbook.worksheets[0]
        rows, lines = [], []
        for number, values in enumerate(
                sheet.iter_rows(min_row=2, max_col=len(SITE_IMPORT_HEADERS),
                                values_only=True), start=2):
            cells = [_cell_text(value) for value in values]
            cells += [""] * (len(SITE_IMPORT_HEADERS) - len(cells))
            if not any(cell.strip() for cell in cells):
                continue
            # Example rows are marked by name so an unedited template imports
            # nothing instead of creating a demo site.
            if cells[0].strip().startswith("示例-"):
                continue
            rows.append({"name": cells[0], "code": cells[1], "project_name": cells[2],
                         "type": cells[3], "notes": cells[4]})
            lines.append(number)
            if len(rows) > 500:
                raise RequestError(400, "单次最多导入 500 行")
        if not rows:
            raise RequestError(400, "没有可导入的数据行")
        return rows, lines
    finally:
        workbook.close()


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

    def _validate_import_request(self):
        """Host/Origin/same-site checks, then the local token (missing -> 401)."""
        self._validate_host()
        origin = self.headers.get("Origin")
        if origin and origin not in self.server.allowed_origins:
            raise RequestError(403, "已拒绝来自其他网页的本地写入请求。")
        if self.headers.get("Sec-Fetch-Site") == "cross-site":
            raise RequestError(403, "已拒绝跨站写入。")
        supplied = self.headers.get("X-Local-Token", "")
        if not supplied:
            raise RequestError(401, "未授权：缺少本地访问令牌。")
        if not secrets.compare_digest(supplied, self.server.token):
            raise RequestError(403, "本地页面连接已更新，请刷新页面重试。")

    def _drain_body(self, size):
        """Discard a bounded oversized upload so the client can read our 413."""
        remaining = min(size, MAX_IMPORT_BYTES + 2 * 1024 * 1024)
        while remaining > 0:
            chunk = self.rfile.read(min(65536, remaining))
            if not chunk:
                return
            remaining -= len(chunk)

    def _send_site_import_template(self):
        data = _site_import_template()
        disposition = ("attachment; filename*=UTF-8''"
                       + quote(SITE_IMPORT_FILENAME, safe="")
                       + "; filename=sites-import-template.xlsx")
        self._headers(200, XLSX_CONTENT_TYPE, len(data),
                      {"Content-Disposition": disposition})
        self.wfile.write(data)

    def _import_sites(self):
        self._validate_import_request()
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if content_type not in (XLSX_CONTENT_TYPE, "application/octet-stream"):
            raise RequestError(415, "请上传 Excel(.xlsx) 文件。")
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise RequestError(400, "请求长度无效。")
        if size <= 0:
            raise RequestError(400, "无法读取 Excel 文件")
        if size > MAX_IMPORT_BYTES:
            self._drain_body(size)
            raise RequestError(413, "导入文件不能超过 5MB。")
        data = self.rfile.read(size)
        if len(data) > MAX_IMPORT_BYTES:
            raise RequestError(413, "导入文件不能超过 5MB。")
        rows, lines = _read_site_import_rows(data)
        result = self.server.store.import_sites(rows)
        skipped = []
        for item in result["skipped"]:
            position = item["row"] - 1
            skipped.append({
                "row": lines[position] if 0 <= position < len(lines) else item["row"],
                "name": item["name"], "reason": item["reason"]})
        return self._json(200, {
            "created_count": len(result["created"]),
            "skipped_count": len(skipped),
            "created": [{"id": site["id"], "name": site["name"]} for site in result["created"]],
            "skipped": skipped,
            "total": result["total"],
        })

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
            if path == "/api/sites/import-template":
                # Read-only download: the same-origin page needs no write token.
                return self._send_site_import_template()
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
        if method == "POST" and path == "/api/sites/import":
            # Raw xlsx body: auth/Origin/Host are checked here, not as JSON.
            return self._import_sites()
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
            if path == "/api/materials/documents/bulk-status":
                self.server.store._validate_keys(body, {"ids", "status"})
                return self._json(200, self.server.store.bulk_set_status(
                    body.get("ids"), body.get("status")))
            if path == "/api/sites/bulk-update":
                self.server.store._validate_keys(body, {"ids", "updates"})
                return self._json(200, {"updated": self.server.store.bulk_update_sites(
                    body.get("ids"), body.get("updates"))})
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
