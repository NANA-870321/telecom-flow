"""Offline, single-user telecom workflow preview. No third-party packages required."""
from __future__ import annotations

import argparse
import base64
import binascii
import io
import json
import logging
import mimetypes
import os
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import sys
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlsplit
from urllib.request import urlopen
import webbrowser

from storage import ConflictError, Store, ValidationError

APP_DIR = Path(__file__).resolve().parent
MAX_JSON_BYTES = 15 * 1024 * 1024
MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024
MAX_IMPORT_BYTES = 5 * 1024 * 1024
MAX_BACKUP_IMPORT_BYTES = 512 * 1024 * 1024
XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
SITE_IMPORT_FILENAME = "站点导入模板.xlsx"
SITE_IMPORT_HEADERS = ("站点工程名称*", "来源编码", "项目归属（项目名称）", "工程类型",
                       "派单日期", "立项日期", "现场实际完工日期", "档案备注")
SITE_IMPORT_EXAMPLE = ("示例-示例站点（本行可删除，请勿导入）", "示例编码001", "", "",
                       "", "", "", "示例数据，导入前请删除本行")
SITE_IMPORT_GUIDE = (
    "1. 必填项：站点工程名称* 必填（最多 500 字符）；其余列均可选。",
    "2. 来源编码：可选（最多 200 字符）；同一项目下站点编码重复会被跳过。",
    "3. 项目归属（项目名称）：必须与系统中已有项目名称完全一致（仅忽略首尾/内部多余空格和大小写）；"
    "留空表示不归属项目；名称不存在或对应多个项目时该行导入失败。",
    "4. 工程类型：可选（最多 100 字符），不填写时保持空白，不再默认“基站”。",
    "5. 派单日期、立项日期、现场实际完工日期：可选；填写时必须为 YYYY-MM-DD 格式的有效日期。项目归属不是“未立项”时，"
    "若立项日期留空且填写了派单日期，立项日期按派单日期填充；未归属/未立项站点立项日期保持为空。",
    "6. 档案备注：可选（最多 2000 字符）。",
    "7. 重复跳过：站点工程名称相同（忽略大小写和多余空格），或同一项目下站点编码相同，"
    "与现有站点或本批内重复都会跳过，不会覆盖已有站点。",
    "8. 示例行：第 2 行以“示例-”开头，仅作格式示范，导入前请删除；以“示例-”开头的数据行不会导入。",
    "9. 单次最多导入 500 个数据行；空行会自动忽略。",
    "10. 请保持表头名称和列顺序：导入优先按表头名称映射；如需兼容旧版模板，A–H 列顺序为站点工程名称、来源编码、项目归属、工程类型、派单日期、立项日期、现场实际完工日期、档案备注。",
)
MATERIAL_IMPORT_FILENAME = "material-import-template.xlsx"
# Column order is the import contract: parsing reads by position (A..R), never
# by a caller-supplied header name.
MATERIAL_IMPORT_HEADERS = (
    "申领单号*",
    "领料人",
    "渠道（纸质/PMS，留空=纸质）",
    "记账方式（实际领用/冲销，留空=实际领用）",
    "单据日期（YYYY-MM-DD，可空）",
    "项目名称（可空；PMS 必填）",
    "物料名称*",
    "规格",
    "单位",
    "数量",
    "实领数量（可空）",
    "分配站点名称或编码（可空；台账内站点，按编码精确匹配优先，其次按名称；重名/找不到报该行错误）",
    "台账外施工站点名称（可空；与12互斥，同一行只能二选一）",
    "施工队/接收人（台账外时可用）",
    "台账外项目名称",
    "台账外站点编码",
    "分配数量（可空；填12或13时必填正数）",
    "备注（行级备注，合并到单据 notes 换行保留）",
    "领回实物日期（YYYY-MM-DD，可空）",
    "单据状态（可空=待核对；草稿/已申领/已领用/已作废/待核对/调拨）",
    "调拨来源（可空；调拨单可填）",
)
MATERIAL_IMPORT_EXAMPLE = (
    "示例-20261101-001", "张三", "纸质", "实际领用", "2026-11-01",
    "示例项目（可删除）", "光缆", "G.652D|GYTS|24芯", "公里", 1, "",
    "示例编码001", "", "", "", "", 1, "示例行，导入前请删除", "", "", "")
MATERIAL_IMPORT_GUIDE = (
    "1. 按单号合并：申领单号* 相同的多行合并为一张单据，一行一个物料；申领单号与物料名称* 必填。",
    "2. 渠道：填写“纸质”或“PMS”，留空按“纸质”处理；记账方式：填写“实际领用”或“冲销”，"
    "留空按“实际领用”处理。",
    "3. 单据日期：可空；填写时必须是 YYYY-MM-DD 格式的有效日期。",
    "4. 项目名称：必须与系统中已有项目名称完全一致（仅忽略首尾/内部多余空格和大小写）；"
    "找不到时按空项目导入，但渠道为 PMS 时项目名称必填且必须存在。",
    "5. 数量单位：数量按十进制数字填写（最多 6 位小数，不能为负）；单位请填写简短文本。",
    "6. 分配站点名称或编码：可空；台账内站点按编码精确匹配优先，其次按名称；"
    "名称匹配到多个时会报错，请改用编码。",
    "7. 台账外施工站点名称：可空；与“分配站点名称或编码”互斥，同一行只能二选一。",
    "8. 分配数量：填写第 12 列或第 13 列时必填，且必须是正数；未填写站点时不要填写分配数量。",
    "9. 单据状态：可空时按“待核对”导入；可填写草稿、已申领、已领用、已作废、待核对、调拨，同一单号多行必须一致。",
    "10. 单次上限 500 行/200 单：超过上限会拒绝整批导入；空行与“示例-”开头的示例行自动跳过。",
    "11. 重复单号：与系统中已有单据（同渠道、单号相同且未作废）重复时会失败；"
    "本批内相同单号会合并，不会重复建单。",
    "12. 备注：行级备注会合并到单据备注，去重后用换行保留。",
    "13. 领回实物日期：可空；填写时必须是 YYYY-MM-DD 格式的有效日期，且不能早于单据日期。",
    "14. 调拨来源：可空；站点调拨单可填写调出站点名称，同一单号多行取首次填写的值。",
)
MATERIAL_IMPORT_MAX_ROWS = 500
MATERIAL_IMPORT_MAX_NUMBERS = 200
ID = r"[A-Za-z0-9_-]{1,100}"
LOG = logging.getLogger("telecom-flow")


def _onedrive_backup_status() -> dict:
    """Read the external OneDrive backup task's last-run log, read-only."""
    roots = []
    for key in ("OneDrive", "OneDriveCommercial", "OneDriveConsumer"):
        value = (os.environ.get(key) or "").strip()
        if value:
            roots.append(Path(value))
    roots.append(Path.home() / "OneDrive")
    seen = set()
    candidates = []
    for root in roots:
        folder = root / "通信工作台备份"
        key = str(folder).lower()
        if key not in seen:
            seen.add(key)
            candidates.append(folder)
    folder = next((item for item in candidates if item.is_dir()), candidates[0])
    log = folder / "_logs" / "last-backup.json"
    if not log.is_file():
        return {
            "configured": folder.is_dir(),
            "folder": str(folder),
            "log_exists": False,
            "last": None,
            "message": "尚未检测到 OneDrive 自动备份记录",
        }
    try:
        if log.stat().st_size > 128 * 1024:
            raise ValueError("log too large")
        payload = json.loads(log.read_text(encoding="utf-8-sig"))
        if not isinstance(payload, dict):
            raise ValueError("log is not an object")
    except (OSError, ValueError, UnicodeError, json.JSONDecodeError):
        return {
            "configured": True,
            "folder": str(folder),
            "log_exists": True,
            "last": None,
            "message": "OneDrive 备份日志无法读取",
        }
    try:
        size_mb = round(float(payload.get("size_mb") or 0), 2)
    except (TypeError, ValueError):
        size_mb = 0
    try:
        kept = int(payload.get("kept_zip_count") or 0)
    except (TypeError, ValueError):
        kept = 0
    last = {
        "status": str(payload.get("status") or "")[:40],
        "completed_at": str(payload.get("completed_at") or "")[:40],
        "zip_name": Path(str(payload.get("zip") or "")).name[:240],
        "size_mb": size_mb,
        "kept_zip_count": kept,
        "local_backup_name": str(payload.get("local_backup_name") or "")[:240],
        "error": str(payload.get("error") or "")[:300],
    }
    return {
        "configured": True,
        "folder": str(folder),
        "log_exists": True,
        "last": last,
        "message": "",
    }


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
    for column, width in zip("ABCDEFGH", (34, 20, 34, 16, 16, 16, 16, 48)):
        sheet.column_dimensions[column].width = width
    sheet.freeze_panes = "A2"
    sheet.auto_filter.ref = "A1:H1"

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
        values_iter = sheet.iter_rows(min_row=1, max_col=len(SITE_IMPORT_HEADERS),
                                      values_only=True)
        try:
            header_cells = [_cell_text(value).strip() for value in next(values_iter)]
        except StopIteration:
            raise RequestError(400, "没有可导入的数据行") from None
        header_cells += [""] * (len(SITE_IMPORT_HEADERS) - len(header_cells))
        aliases = {
            "站点工程名称*": "name", "站点工程名称": "name",
            "来源编码": "code", "项目归属（项目名称）": "project_name",
            "项目归属": "project_name", "工程类型": "type",
            "派单日期": "dispatch_date", "立项日期": "initiation_date",
            "现场实际完工日期": "actual_completed_at",
            "现场实际完工": "actual_completed_at", "档案备注": "notes",
            "备注": "notes",
        }
        layout = {aliases[header]: index for index, header in enumerate(header_cells)
                  if header in aliases}
        if "name" not in layout:
            raise RequestError(400, "表头需包含站点工程名称")
        for number, values in enumerate(values_iter, start=2):
            cells = [_cell_text(value) for value in values]
            cells += [""] * (len(SITE_IMPORT_HEADERS) - len(cells))
            if not any(cell.strip() for cell in cells):
                continue
            # Example rows are marked by name so an unedited template imports
            # nothing instead of creating a demo site.
            if cells[layout["name"]].strip().startswith("示例-"):
                continue
            entry = {field: cells[index] for field, index in layout.items()}
            for field in ("name", "code", "project_name", "type", "dispatch_date",
                          "initiation_date", "actual_completed_at", "notes"):
                entry.setdefault(field, "")
            rows.append(entry)
            lines.append(number)
            if len(rows) > 500:
                raise RequestError(400, "单次最多导入 500 行")
        if not rows:
            raise RequestError(400, "没有可导入的数据行")
        return rows, lines
    finally:
        workbook.close()


def _material_import_template():
    """Build the downloadable 21-column material import .xlsx in memory."""
    workbook = _openpyxl(load=False)()
    from openpyxl.styles import Alignment, Font, PatternFill

    sheet = workbook.active
    sheet.title = "Sheet1"
    sheet.append(list(MATERIAL_IMPORT_HEADERS))
    for cell in sheet[1]:
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="DDEBF7")
        cell.alignment = Alignment(horizontal="center", vertical="center",
                                   wrap_text=True)
    sheet.append(list(MATERIAL_IMPORT_EXAMPLE))
    sheet.row_dimensions[1].height = 30
    sheet.row_dimensions[2].height = 22
    widths = (18, 12, 22, 26, 22, 22, 18, 22, 10, 10, 14, 36, 30, 20, 20, 18, 18, 36, 18, 30, 20)
    for column, width in zip("ABCDEFGHIJKLMNOPQRSTU", widths):
        sheet.column_dimensions[column].width = width
    sheet.freeze_panes = "A2"
    sheet.auto_filter.ref = "A1:U1"

    guide = workbook.create_sheet("填写说明")
    guide.column_dimensions["A"].width = 120
    title = guide.cell(row=1, column=1, value="物资申领单批量导入填写说明")
    title.font = Font(bold=True, size=13)
    for offset, line in enumerate(MATERIAL_IMPORT_GUIDE, start=3):
        cell = guide.cell(row=offset, column=1, value=line)
        cell.alignment = Alignment(wrap_text=True, vertical="top")
        guide.row_dimensions[offset].height = 40
    stream = io.BytesIO()
    workbook.save(stream)
    workbook.close()
    return stream.getvalue()


def _material_import_cell(value):
    """Cell text for the material template, including Excel date cells."""
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return _cell_text(value)


def _material_import_channel(value):
    """Map an explicit channel cell; a blank continuation cell inherits."""
    text = value.strip()
    if not text:
        return None
    if text == "纸质":
        return "paper"
    if text.casefold() == "pms":
        return "pms"
    raise ValidationError("渠道只能填写“纸质”或“PMS”")


def _material_import_mode(value):
    """Map an explicit mode cell; a blank continuation cell inherits."""
    text = value.strip()
    if not text:
        return None
    if text == "实际领用":
        return "physical"
    if text == "冲销":
        return "writeoff"
    raise ValidationError("记账方式只能填写“实际领用”或“冲销”")


def _material_import_date(value):
    text = value.strip()
    if not text:
        return ""
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        raise ValidationError("单据日期格式必须是 YYYY-MM-DD")
    try:
        date.fromisoformat(text)
    except ValueError:
        raise ValidationError("单据日期无效") from None
    return text


def _material_import_quantity(value, label, *, positive=False):
    """Validate one quantity cell, returning its text (the store canonicalizes)."""
    token = value.strip()
    if not token:
        return None
    if len(token) > 100 or not re.fullmatch(
            r"[+\-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+\-]?\d+)?", token):
        raise ValidationError(f"{label}格式无效")
    try:
        number = Decimal(token)
    except InvalidOperation:
        raise ValidationError(f"{label}格式无效") from None
    if not number.is_finite():
        raise ValidationError(f"{label}格式无效")
    if positive and number <= 0:
        raise ValidationError(f"{label}必须是正数")
    if number < 0 or number > Decimal("1000000000"):
        raise ValidationError(f"{label}必须在 0 到 1000000000 之间")
    if number.as_tuple().exponent < -6:
        raise ValidationError(f"{label}最多保留 6 位小数")
    return token


def _material_import_site(sites, value):
    """Resolve an in-ledger site: exact code first, then exact name."""
    text = value.strip()
    code_matches = [site for site in sites if site["code"] == text]
    if len(code_matches) == 1:
        return code_matches[0]
    if len(code_matches) > 1:
        raise ValidationError("站点编码匹配到多个，请改用站点名称")
    name_matches = [site for site in sites if site["name"] == text]
    if len(name_matches) == 1:
        return name_matches[0]
    if len(name_matches) > 1:
        raise ValidationError("站点名称匹配到多个，请改用编码")
    raise ValidationError(f"找不到站点：{text}")


def _material_import_sites(store):
    # Read-only snapshot; every site lookup in this import is resolved against
    # it before any document is written. No production instance is involved.
    with store._connect() as connection:
        connection.execute("BEGIN")
        return [dict(row) for row in connection.execute(
            "SELECT id,name,code FROM sites ORDER BY rowid")]


def _material_import_line(cells, sites):
    """Build one material line plus its optional allocation from a data row."""
    material_name = cells[6].strip()
    if not material_name:
        raise ValidationError("物料名称必填")
    quantity = _material_import_quantity(cells[9], "数量")
    actual_quantity = _material_import_quantity(cells[10], "实领数量")
    site_ref = cells[11].strip()
    external_name = cells[12].strip()
    external_team = cells[13].strip()
    external_project = cells[14].strip()
    external_code = cells[15].strip()
    allocation_text = cells[16].strip()
    if site_ref and external_name:
        raise ValidationError("分配站点与台账外施工站点只能二选一")
    allocations = []
    if site_ref or external_name:
        if not allocation_text:
            raise ValidationError("填写分配站点时必须填写分配数量")
        allocation_quantity = _material_import_quantity(
            allocation_text, "分配数量", positive=True)
        allocation = {"id": str(uuid.uuid4()), "site_id": None,
                      "quantity": allocation_quantity}
        if site_ref:
            if external_team or external_project or external_code:
                raise ValidationError("台账内站点分配不能填写台账外站点信息")
            allocation["site_id"] = _material_import_site(sites, site_ref)["id"]
        else:
            allocation["external_site_name"] = external_name
            allocation["external_site_code"] = external_code
            allocation["external_site_team"] = external_team
            allocation["external_site_project"] = external_project
            allocation["external_site_note"] = ""
        allocations.append(allocation)
    elif external_team or external_project or external_code:
        raise ValidationError("填写台账外站点信息时必须填写台账外施工站点名称")
    elif allocation_text:
        raise ValidationError("填写分配数量时必须选择分配站点")
    return {"id": str(uuid.uuid4()), "material_name": material_name,
            "spec": cells[7].strip(), "unit": cells[8].strip(),
            "quantity": quantity, "actual_quantity": actual_quantity,
            "allocations": allocations}


def _read_material_import_rows(data):
    """Read the first worksheet into grouped-import rows with sheet line numbers."""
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
        rows = []
        for number, values in enumerate(
                sheet.iter_rows(min_row=2, max_col=len(MATERIAL_IMPORT_HEADERS),
                                values_only=True), start=2):
            cells = [_material_import_cell(value) for value in values]
            cells += [""] * (len(MATERIAL_IMPORT_HEADERS) - len(cells))
            if not any(cell.strip() for cell in cells):
                continue
            # An unedited template must import nothing rather than demo data.
            if cells[0].strip().startswith("示例-"):
                continue
            rows.append({"row": number, "cells": cells})
            if len(rows) > MATERIAL_IMPORT_MAX_ROWS:
                raise RequestError(400, "单次最多导入 500 行")
        if not rows:
            raise RequestError(400, "没有可导入的数据行")
        numbers = []
        for item in rows:
            number = item["cells"][0].strip()
            if number and number not in numbers:
                numbers.append(number)
                if len(numbers) > MATERIAL_IMPORT_MAX_NUMBERS:
                    raise RequestError(400, "单次最多导入 200 个申领单号")
        return rows
    finally:
        workbook.close()


def _import_material_documents(store, rows):
    """Group rows by number, then create one needs_review document per number.

    Every document is an independent store transaction: a row/document failure
    is reported in ``failed`` and never rolls back documents already created.
    """
    sites = _material_import_sites(store)
    groups, failed = {}, []
    for item in rows:
        cells, row_number = item["cells"], item["row"]
        number = cells[0].strip()
        if not number:
            failed.append({"number": "", "row": row_number,
                           "reason": "申领单号必填"})
            continue
        group = groups.setdefault(number, {
            "number": number, "first_row": row_number, "lines": [], "errors": [],
            "channel": None, "mode": None, "date": "", "person": "",
            "received_date": "", "status": "", "transfer_source": "",
            "project_name": "", "notes": []})
        try:
            channel = _material_import_channel(cells[2])
            if channel is not None:
                if group["channel"] is not None and channel != group["channel"]:
                    raise ValidationError("同一单号内渠道不一致")
                group["channel"] = channel
            mode = _material_import_mode(cells[3])
            if mode is not None:
                if group["mode"] is not None and mode != group["mode"]:
                    raise ValidationError("同一单号内记账方式不一致")
                group["mode"] = mode
            row_date = _material_import_date(cells[4])
            if row_date and not group["date"]:
                group["date"] = row_date
            row_received = _material_import_date(cells[18])
            if row_received:
                if group["received_date"] and group["received_date"] != row_received:
                    raise ValidationError("同一单号内领回实物日期不一致")
                group["received_date"] = row_received
            status_text = cells[19].strip()
            if status_text:
                status_map = {"草稿": "draft", "已申领": "requested", "已领用": "received",
                              "已作废": "voided", "待核对": "needs_review", "调拨": "transfer"}
                if status_text not in status_map:
                    raise ValidationError("单据状态只能填写草稿、已申领、已领用、已作废、待核对或调拨")
                row_status = status_map[status_text]
                if group["status"] and group["status"] != row_status:
                    raise ValidationError("同一单号内单据状态不一致")
                group["status"] = row_status
            transfer_source = cells[20].strip()
            if transfer_source and not group["transfer_source"]:
                group["transfer_source"] = transfer_source
            person = cells[1].strip()
            if person and not group["person"]:
                group["person"] = person
            project_name = cells[5].strip()
            if project_name and not group["project_name"]:
                group["project_name"] = project_name
            line = _material_import_line(cells, sites)
        except ValidationError as exc:
            group["errors"].append({"row": row_number, "reason": str(exc)})
            continue
        note = cells[17].strip()
        if note:
            group["notes"].append(note)
        group["lines"].append(line)

    created, imported_rows = [], 0
    for number, group in groups.items():
        if group["errors"]:
            failed.extend({"number": number, **error} for error in group["errors"])
            continue
        try:
            channel = group["channel"] or "paper"
            mode = group["mode"] or "physical"
            project_id = None
            if group["project_name"]:
                project = store.resolve_project_by_name(group["project_name"])
                if project is not None:
                    project_id = project["id"]
                elif channel == "pms":
                    raise ValidationError("PMS单据的项目名称不存在或未填写")
            if channel == "pms" and not project_id:
                raise ValidationError("PMS单据必须填写项目名称")
            payload = {
                "id": str(uuid.uuid4()),
                "number": number,
                "channel": channel,
                "mode": mode,
                "status": group["status"] or "needs_review",
                "date": group["date"],
                "received_date": group["received_date"],
                "transfer_source": group["transfer_source"],
                "person": group["person"],
                "project_id": project_id,
                "formal_confirmed": False,
                "notes": "\n".join(dict.fromkeys(group["notes"])),
                "lines": group["lines"],
            }
            document = store.create_material_document(payload)
        except (ValidationError, ConflictError) as exc:
            failed.append({"number": number, "row": group["first_row"],
                           "reason": str(exc)})
        except KeyError:
            failed.append({"number": number, "row": group["first_row"],
                           "reason": "单据关联记录不存在"})
        except sqlite3.Error:
            failed.append({"number": number, "row": group["first_row"],
                           "reason": "单据写入本地数据库失败，请重试"})
        else:
            created.append({"number": document["number"], "id": document["id"],
                            "lines": len(document["lines"])})
            imported_rows += len(document["lines"])
    failed.sort(key=lambda item: item["row"])
    return {"created": created, "failed": failed, "imported_rows": imported_rows}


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

    def _send_material_import_template(self):
        data = _material_import_template()
        disposition = ("attachment; filename*=UTF-8''"
                       + quote(MATERIAL_IMPORT_FILENAME, safe="")
                       + f"; filename={MATERIAL_IMPORT_FILENAME}")
        self._headers(200, XLSX_CONTENT_TYPE, len(data),
                      {"Content-Disposition": disposition})
        self.wfile.write(data)

    def _import_backup_zip(self):
        # Raw ZIP body: auth/Origin/Host are checked here, not as JSON.
        self._validate_write(require_json=False)
        content_type = self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()
        if content_type not in ("application/zip", "application/x-zip-compressed",
                                "application/octet-stream"):
            raise RequestError(415, "请上传 ZIP 备份文件。")
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise RequestError(400, "请求长度无效。")
        if size <= 0:
            raise RequestError(400, "无法读取备份 ZIP 文件。")
        if size > MAX_BACKUP_IMPORT_BYTES:
            remaining = size
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
            raise RequestError(413, "备份 ZIP 不能超过 512MB。")
        query = parse_qs(urlsplit(self.path).query)
        filename = unquote((query.get("filename") or ["backup.zip"])[0])[:240]
        if not filename.lower().endswith(".zip"):
            raise RequestError(400, "只支持 .zip 备份文件。")
        temp = self.server.store.data_dir / f".backup-upload-{uuid.uuid4().hex}.zip"
        try:
            remaining = size
            with temp.open("wb") as output:
                while remaining > 0:
                    chunk = self.rfile.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    output.write(chunk)
                    remaining -= len(chunk)
            if remaining:
                raise RequestError(400, "备份 ZIP 上传不完整，请重试。")
            if temp.stat().st_size != size:
                raise RequestError(400, "备份 ZIP 上传不完整，请重试。")
            return self._json(200, {"import": self.server.store.import_backup_zip(temp, filename)})
        finally:
            try:
                temp.unlink()
            except OSError:
                pass

    def _import_materials(self):
        # Raw xlsx body: auth/Origin/Host are checked here, not as JSON.
        self._validate_write(require_json=False)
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
        rows = _read_material_import_rows(data)
        return self._json(200, _import_material_documents(self.server.store, rows))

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

    # ---- Local AI access ------------------------------------------------
    def _ai_is_local(self):
        return self.client_address[0] in ("127.0.0.1", "::1", "::ffff:127.0.0.1")

    def _ai_bearer(self):
        raw = self.headers.get("Authorization", "")
        return raw[7:].strip() if raw.lower().startswith("bearer ") else ""

    def _ai_openapi(self):
        return {
            "openapi": "3.1.0",
            "info": {"title": "通信工程流程工作台 AI 接口", "version": "1.0.0",
                     "description": "仅限本机访问；Bearer AI 令牌；账号密码库不开放，V1 不提供删除。"},
            "servers": [{"url": "/api/ai/v1"}],
            "paths": {
                "/meta": {"get": {"summary": "接口、节点、字段与项目目录"}},
                "/overview": {"get": {"summary": "全量项目与五个关注节点的缺口汇总"}},
                "/sites": {"get": {"summary": "查询站点", "parameters": [
                    {"name": "q", "in": "query", "schema": {"type": "string"}},
                    {"name": "project_id", "in": "query", "schema": {"type": "string"}},
                    {"name": "limit", "in": "query", "schema": {"type": "integer", "maximum": 200}},
                    {"name": "offset", "in": "query", "schema": {"type": "integer"}}]}},
                "/sites/{id}": {
                    "get": {"summary": "读取单个站点完整业务字段、节点与实际用料"},
                    "patch": {"summary": "修改站点字段或节点状态；写入审计包含修改前后值",
                              "requestBody": {"required": True, "content": {"application/json": {"schema": {"type": "object"}}}}}},
                "/projects": {"get": {"summary": "项目列表"}},
                "/materials": {"get": {"summary": "物资申领单据与分配"}},
                "/memos": {"get": {"summary": "备忘记录"}},
                "/reminders": {"get": {"summary": "提醒与自动规则"}},
            },
        }

    def _ai_docs(self):
        return """<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>AI 接口说明</title>
<style>body{font:14px/1.7 system-ui,"Microsoft YaHei",sans-serif;max-width:900px;margin:40px auto;padding:0 24px;color:#223d52}code,pre{background:#f1f5f8;border-radius:6px}code{padding:2px 5px}pre{padding:14px;overflow:auto}h1{font-size:26px}h2{font-size:18px;margin-top:28px}</style>
<h1>通信工程流程工作台 · AI 接口</h1>
<p>仅监听本机。AI 客户端使用 <code>Authorization: Bearer &lt;令牌&gt;</code> 访问；令牌在“数据与备份 → AI 接入”创建，可随时吊销。账号密码库不开放，V1 不允许删除。</p>
<h2>示例</h2><pre>curl -H "Authorization: Bearer ai_xxx" http://127.0.0.1:8766/api/ai/v1/overview
curl -X PATCH -H "Authorization: Bearer ai_xxx" -H "Content-Type: application/json" \
  -d '{"nodes":{"installation":{"status":"done","date":"2026-11-26"}}}' \
  http://127.0.0.1:8766/api/ai/v1/sites/&lt;站点ID&gt;</pre>
<h2>可用路径</h2><ul><li><code>GET /meta</code>：节点、可写字段、项目目录</li><li><code>GET /overview</code>：项目与缺口汇总</li><li><code>GET /sites?q=&amp;project_id=&amp;limit=</code></li><li><code>GET /sites/{id}</code></li><li><code>PATCH /sites/{id}</code>：只能改站点白名单字段与节点</li><li><code>GET /projects</code>、<code>/materials</code>、<code>/memos</code>、<code>/reminders</code></li></ul>
<p>每次调用（含读取）写入 AI 审计；PATCH 额外保存修改前后 JSON、客户端、路径、状态、IP 与 User-Agent。审计可在数据页查看，最多保留最近 5000 条。</p>
<p>OpenAPI: <a href="/api/ai/v1/openapi.json">/api/ai/v1/openapi.json</a></p></html>"""

    def _ai_log(self, client, method, path, action, status, entity="", entity_id="",
                before=None, after=None):
        try:
            self.server.store.log_ai_call(
                client, method, path, action, status, entity, entity_id, before, after,
                self.client_address[0], self.headers.get("User-Agent", ""))
        except Exception:
            LOG.exception("AI audit failed")

    def _ai_dispatch(self, method, path):
        if not self._ai_is_local():
            raise RequestError(403, "AI 接口仅允许本机访问。")
        if path == "/api/ai/v1/openapi.json":
            return self._json(200, self._ai_openapi())
        if path == "/api/ai/v1/docs":
            data = self._ai_docs().encode("utf-8")
            self._headers(200, "text/html; charset=utf-8", len(data))
            return self.wfile.write(data)
        client = self.server.store.authenticate_ai_token(self._ai_bearer())
        if not client:
            return self._json(401, {"error": "AI 令牌无效或已吊销。"})
        query = parse_qs(urlsplit(self.path).query)
        def one(name, default=""):
            return (query.get(name) or [default])[0]

        if method == "GET":
            if path == "/api/ai/v1/meta":
                value = self.server.store.ai_catalog(); action = "meta"
            elif path == "/api/ai/v1/overview":
                value = self.server.store.ai_overview(); action = "overview"
            elif path == "/api/ai/v1/projects":
                value = {"projects": self.server.store.ai_catalog()["projects"]}; action = "projects"
            elif path == "/api/ai/v1/sites":
                try:
                    limit = int(one("limit", "50")); offset = int(one("offset", "0"))
                except ValueError:
                    return self._json(400, {"error": "limit/offset 必须是整数。"})
                value = self.server.store.ai_list_sites(one("q"), one("project_id"), limit, offset)
                action = "sites"
            else:
                site = re.fullmatch(r"/api/ai/v1/sites/([0-9a-fA-F-]{36})", path)
                if site:
                    try:
                        value = {"site": self.server.store.ai_get_site(site.group(1))}
                    except KeyError:
                        return self._json(404, {"error": "站点不存在。"})
                    self._ai_log(client, method, path, "site", 200, "site", site.group(1))
                    return self._json(200, value)
                if path == "/api/ai/v1/materials":
                    value = self.server.store.materials_bootstrap(); action = "materials"
                elif path == "/api/ai/v1/memos":
                    value = {"memos": self.server.store.list_memos(one("status", "all"), one("q"), False)[:200]}; action = "memos"
                elif path == "/api/ai/v1/reminders":
                    value = {"reminders": self.server.store.list_reminders(),
                             "rules": self.server.store.list_reminder_rules()}; action = "reminders"
                else:
                    return self._json(404, {"error": "未找到 AI 接口。"})
            self._ai_log(client, method, path, action, 200)
            return self._json(200, value)

        if method == "PATCH":
            site = re.fullmatch(r"/api/ai/v1/sites/([0-9a-fA-F-]{36})", path)
            if not site:
                return self._json(404, {"error": "未找到 AI 接口。"})
            if "write" not in client.get("permissions", []):
                self._ai_log(client, method, path, "write", 403, "site", site.group(1))
                return self._json(403, {"error": "该 AI 令牌没有写入权限。"})
            body = self._read_json()
            try:
                before = self.server.store.ai_get_site(site.group(1))
                after = self.server.store.update_site(site.group(1), body)
                payload = self.server.store._ai_site_payload(after, before.get("project_name", ""))
            except KeyError:
                self._ai_log(client, method, path, "write", 404, "site", site.group(1))
                return self._json(404, {"error": "站点不存在。"})
            except (ValidationError, RequestError) as exc:
                status = getattr(exc, "status", 400)
                self._ai_log(client, method, path, "write", status, "site", site.group(1))
                return self._json(status, {"error": str(exc)})
            self._ai_log(client, method, path, "write", 200, "site", site.group(1), before, payload)
            return self._json(200, {"site": payload})
        return self._json(405, {"error": "该 AI 接口不支持此方法。"})

    def _ai_admin_dispatch(self, method, path):
        if method == "GET":
            self._validate_write(require_json=False)
            if path == "/api/ai/clients":
                return self._json(200, {"clients": self.server.store.list_ai_clients()})
            if path == "/api/ai/audit":
                query = parse_qs(urlsplit(self.path).query)
                try:
                    limit = int((query.get("limit") or ["30"])[0])
                except ValueError:
                    limit = 30
                return self._json(200, {"audit": self.server.store.list_ai_audit(limit)})
        if method == "POST" and path == "/api/ai/clients":
            self._validate_write()
            return self._json(201, self.server.store.create_ai_client(self._read_json()))
        if method == "DELETE":
            client = re.fullmatch(r"/api/ai/clients/([0-9a-fA-F-]{36})", path)
            if client:
                self._validate_write(require_json=False)
                try:
                    return self._json(200, self.server.store.revoke_ai_client(client.group(1)))
                except KeyError:
                    raise RequestError(404, "AI 客户端不存在。")
        raise RequestError(404, "未找到 AI 管理接口。")

    def _dispatch(self, method):
        self._validate_host()
        path = unquote(urlsplit(self.path).path)
        if path.startswith("/api/ai/clients") or path.startswith("/api/ai/audit"):
            return self._ai_admin_dispatch(method, path)
        if path.startswith("/api/ai/v1/"):
            return self._ai_dispatch(method, path)
        if method == "GET":
            if path == "/api/health":
                return self._json(200, {"ok": True, "app": "telecom-flow", "version": "0.2.0"})
            if path.startswith("/api/") and self.headers.get("Sec-Fetch-Site") == "cross-site":
                raise RequestError(403, "请从本地程序界面读取数据。")
            if path == "/api/shell":
                value = self.server.store.shell()
                value["token"] = self.server.token
                return self._json(200, value)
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
            if path == "/api/materials/import-template":
                # Read-only download: same as the site template, no write token.
                return self._send_material_import_template()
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
            if path == "/api/reminder-rules":
                return self._json(200, self.server.store.list_reminder_rules())
            if path == "/api/reminders":
                return self._json(200, self.server.store.list_reminders())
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
            if path.startswith("/api/memos"):
                query = parse_qs(urlsplit(self.path).query)
                if path == "/api/memos":
                    status = (query.get("status") or ["all"])[0]
                    q = (query.get("q") or [""])[0]
                    trash = (query.get("trash") or ["0"])[0] in ("1", "true")
                    return self._json(200, {"memos": self.server.store.list_memos(status, q, trash)})
                memo_version = re.fullmatch(rf"/api/memos/({ID})/versions/({ID})", path)
                if memo_version:
                    return self._json(200, {"version": self.server.store.get_memo_version(
                        memo_version.group(1), memo_version.group(2))})
                memo = re.fullmatch(rf"/api/memos/({ID})", path)
                if memo:
                    return self._json(200, {"memo": self.server.store.get_memo(memo.group(1))})
            memo_asset = re.fullmatch(rf"/api/memo-assets/({ID})", path)
            if memo_asset:
                info = self.server.store.get_memo_asset(memo_asset.group(1))
                data = Path(info["path"]).read_bytes()
                disposition = "inline; filename*=UTF-8''" + quote(str(info.get("filename", "image")), safe="")
                self._headers(200, info.get("mime") or "application/octet-stream", len(data),
                              {"Content-Disposition": disposition, "Cache-Control": "private, max-age=3600"})
                return self.wfile.write(data)
            if path == "/api/activity":
                query = parse_qs(urlsplit(self.path).query)
                try:
                    limit = int((query.get("limit") or ["50"])[0])
                except ValueError:
                    limit = 50
                return self._json(200, {"activity": self.server.store.list_activity(limit)})
            if path == "/api/credentials/vault":
                return self._json(200, {"vault": self.server.store.credential_vault_status()})
            if path == "/api/credentials/categories":
                return self._json(200, {"categories": self.server.store.list_credential_categories()})
            if path == "/api/credentials":
                return self._json(200, {"entries": self.server.store.list_credentials()})
            if path == "/api/onedrive-backup":
                return self._json(200, _onedrive_backup_status())
            if path == "/api/backups":
                query = parse_qs(urlsplit(self.path).query)
                try:
                    limit = int((query.get("limit") or ["20"])[0])
                except ValueError:
                    limit = 20
                return self._json(200, {"backups": self.server.store.list_backups(limit)})
            site_history = re.fullmatch(rf"/api/sites/({ID})/history", path)
            if site_history:
                return self._json(200, {"activity": self.server.store.list_activity(50, site_history.group(1))})
            usage_list = re.fullmatch(rf"/api/sites/({ID})/material-usages", path)
            if usage_list:
                return self._json(200, {"usages": self.server.store.list_site_material_usages(usage_list.group(1))})
            if path == "/api/sites/query":
                self._validate_write(require_json=False)
                q = parse_qs(urlsplit(self.path).query, keep_blank_values=False)
                def vals(name):
                    return [v for v in q.get(name, []) if v != ""]
                def one(name):
                    return (q.get(name) or [""])[0]
                body = {
                    "view": one("view") or "all",
                    "project_ids": vals("project_ids") or ["all"],
                    "keyword": one("keyword"),
                    "types": vals("types"),
                    "companies": vals("companies"),
                    "problem_status": one("problem_status") or "all",
                    "actual_mode": one("actual_mode") or "all",
                    "actual_date": one("actual_date"),
                    "actual_from": one("actual_from"),
                    "actual_to": one("actual_to"),
                    "initiation_mode": one("initiation_mode") or "all",
                    "initiation_date": one("initiation_date"),
                    "initiation_from": one("initiation_from"),
                    "initiation_to": one("initiation_to"),
                    "completion": one("completion") or "all",
                    "status": one("status") or "all",
                    "node_id": one("node_id"),
                    "node_date_from": one("node_date_from"),
                    "node_date_to": one("node_date_to"),
                    "sort": one("sort") or "default",
                    "dir": one("dir") or "asc",
                    "limit": one("limit") or "20",
                    "offset": one("offset") or "0",
                }
                return self._json(200, self.server.store.query_sites(body))
            site = re.fullmatch(rf"/api/sites/({ID})", path)
            if site:
                return self._json(200, {"site": self.server.store.get_site(site.group(1))})
            if path == "/favicon.ico":
                self._headers(204, "image/x-icon", 0)
                return
            static = {"/": "index.html", "/index.html": "index.html", "/app.js": "app.js", "/styles.css": "styles.css", "/static/app.js": "app.js", "/static/styles.css": "styles.css", "/favicon.svg": "favicon.svg", "/materials.js": "materials.js", "/static/materials.js": "materials.js", "/memos.js": "memos.js", "/static/memos.js": "memos.js", "/static/app-icons.js": "app-icons.js"}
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
            memo_delete = re.fullmatch(rf"/api/memos/({ID})", path)
            if memo_delete:
                query = parse_qs(urlsplit(self.path).query)
                permanent = (query.get("permanent") or ["0"])[0] in ("1", "true")
                return self._json(200, self.server.store.delete_memo(
                    memo_delete.group(1), permanent=permanent))
            reminder_rule = re.fullmatch(rf"/api/reminder-rules/({ID})", path)
            if reminder_rule:
                return self._json(200, self.server.store.delete_reminder_rule(
                    reminder_rule.group(1)))
            reminder = re.fullmatch(rf"/api/reminders/({ID})", path)
            if reminder:
                return self._json(200, self.server.store.delete_reminder(
                    reminder.group(1)))
            material_spec = re.fullmatch(rf"/api/materials/specs/({ID})", path)
            if material_spec:
                return self._json(200, self.server.store.delete_material_spec(
                    material_spec.group(1)))
            material = re.fullmatch(rf"/api/materials/documents/({ID})", path)
            if material:
                return self._delete_documents([material.group(1)])
            credential = re.fullmatch(rf"/api/credentials/({ID})", path)
            if credential:
                return self._json(200, self.server.store.delete_credential(credential.group(1)))
            category = re.fullmatch(r"/api/credentials/categories/([^/]+)", path)
            if category:
                return self._json(200, self.server.store.delete_credential_category(
                    unquote(category.group(1))))
            usage = re.fullmatch(rf"/api/material-usages/({ID})", path)
            if usage:
                return self._json(200, self.server.store.delete_site_material_usage(usage.group(1)))
            site = re.fullmatch(rf"/api/sites/({ID})", path)
            if site:
                return self._delete_sites([site.group(1)])
            raise RequestError(404, "未找到对应操作。")
        if method == "POST" and path == "/api/backups/import":
            # Raw ZIP body: auth/Origin/Host are checked here, not as JSON.
            return self._import_backup_zip()
        if method == "POST" and path == "/api/sites/import":
            # Raw xlsx body: auth/Origin/Host are checked here, not as JSON.
            return self._import_sites()
        if method == "POST" and path == "/api/materials/import":
            # Raw xlsx body: auth/Origin/Host are checked here, not as JSON.
            return self._import_materials()
        if method == "POST" and path == "/api/materials/export":
            self._validate_write(require_json=False)
            body = self._read_json()
            ids = body.get("doc_ids")
            if not isinstance(ids, list) or any(not isinstance(item, str) for item in ids) or len(ids) > 10000:
                raise RequestError(400, "导出单据列表无效")
            data = self.server.store.export_materials_csv(ids).encode("utf-8")
            self._headers(200, "text/csv; charset=utf-8", len(data),
                          {"Content-Disposition": "attachment; filename=materials-export.csv"})
            return self.wfile.write(data)
        if method == "POST" and path == "/api/sites/query":
            # Read-only, but token/origin checks still apply.
            self._validate_write(require_json=False)
            body = self._read_json()
            return self._json(200, self.server.store.query_sites(body))
        self._validate_write()
        body = self._read_json()
        if method == "POST":
            if path == "/api/memos":
                return self._json(201, {"memo": self.server.store.create_memo(body)})
            memo_restore = re.fullmatch(rf"/api/memos/({ID})/restore", path)
            if memo_restore:
                return self._json(200, {"memo": self.server.store.restore_memo(memo_restore.group(1))})
            memo_version_restore = re.fullmatch(rf"/api/memos/({ID})/versions/({ID})/restore", path)
            if memo_version_restore:
                return self._json(200, {"memo": self.server.store.restore_memo_version(
                    memo_version_restore.group(1), memo_version_restore.group(2))})
            memo_asset = re.fullmatch(rf"/api/memos/({ID})/assets", path)
            if memo_asset:
                if not isinstance(body.get("filename"), str) or not isinstance(body.get("content_base64"), str):
                    raise RequestError(400, "缺少图片名称或内容。")
                try:
                    content = base64.b64decode(body["content_base64"], validate=True)
                except (ValueError, binascii.Error):
                    raise RequestError(400, "图片内容格式错误。")
                if not content or len(content) > MAX_ATTACHMENT_BYTES:
                    raise RequestError(413, "图片不能为空，且不能超过10MB。")
                return self._json(201, {"asset": self.server.store.add_memo_asset(
                    memo_asset.group(1), body["filename"], content)})
            usage_site = re.fullmatch(rf"/api/sites/({ID})/material-usages", path)
            if usage_site:
                return self._json(201, {"usage": self.server.store.create_site_material_usage(usage_site.group(1), body)})
            if path == "/api/export":
                site_ids = body.get("site_ids")
                if not isinstance(site_ids, list) or not all(isinstance(item, str) for item in site_ids):
                    raise RequestError(400, "site_ids 必须是站点 ID 列表")
                if len(site_ids) > 10000:
                    raise RequestError(400, "一次最多导出10000个站点")
                csv_text = self.server.store.export_csv(site_ids)
                data = (csv_text if csv_text.startswith("\ufeff") else "\ufeff" + csv_text).encode("utf-8")
                self._headers(200, "text/csv; charset=utf-8", len(data), {"Content-Disposition": "attachment; filename=telecom-flow-export.csv"})
                return self.wfile.write(data)
            if path == "/api/reminder-rules":
                return self._json(201, {"rule": self.server.store.create_reminder_rule(body)})
            if path == "/api/reminders/rules":
                return self._json(200, {"rules": self.server.store.update_reminder_rules(body)})
            if path == "/api/reminders":
                return self._json(201, {"reminder": self.server.store.create_reminder(body)})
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
            if path == "/api/credentials/vault":
                return self._json(201, {"vault": self.server.store.setup_credential_vault(body)})
            if path == "/api/credentials/vault/rekey":
                return self._json(200, {"vault": self.server.store.rekey_credential_vault(body)})
            if path == "/api/credentials/vault/recovery":
                return self._json(200, {"vault": self.server.store.set_credential_recovery(body)})
            if path == "/api/credentials/vault/reset":
                if body.get("confirm") is not True:
                    raise RequestError(400, "重置密码库需要明确确认")
                return self._json(200, {"vault": self.server.store.reset_credential_vault()})
            if path == "/api/credentials/categories":
                return self._json(201, {"category": self.server.store.create_credential_category(body)})
            if path == "/api/credentials/categories/assign":
                return self._json(200, {"assignment": self.server.store.assign_credentials_category(body)})
            if path == "/api/credentials":
                return self._json(201, {"credential": self.server.store.create_credential(body)})
            node_restore = re.fullmatch(rf"/api/sites/({ID})/history/(\d+)/restore", path)
            if node_restore:
                if body.get("confirm") is not True:
                    raise RequestError(400, "回退节点需要明确确认")
                return self._json(200, {"site": self.server.store.restore_node_from_activity(
                    node_restore.group(1), int(node_restore.group(2)))})
            if path == "/api/backups/prune":
                dry_run = body.get("dry_run", True)
                if not isinstance(dry_run, bool):
                    raise RequestError(400, "dry_run 必须是布尔值")
                result = self.server.store.prune_backups(
                    dry_run=dry_run,
                    keep_days=int(body.get("keep_days", 10)),
                    keep_months=int(body.get("keep_months", 1)),
                    hard_cap=int(body.get("hard_cap", 40)))
                return self._json(200, result)
            if path == "/api/backup":
                return self._json(200, self.server.store.backup())
            restore_backup = re.fullmatch(r"/api/backups/([0-9]{8}-[0-9]{6}-[0-9a-f]{32})/restore", path)
            if restore_backup:
                if body.get("confirm") is not True:
                    raise RequestError(400, "恢复操作需要明确确认")
                return self._json(200, {"restore": self.server.store.restore_backup(
                    restore_backup.group(1))})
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
            memo = re.fullmatch(rf"/api/memos/({ID})", path)
            if memo:
                return self._json(200, {"memo": self.server.store.update_memo(memo.group(1), body)})
            project = re.fullmatch(rf"/api/projects/({ID})", path)
            if project:
                return self._json(200, {"project": self.server.store.update_project(project.group(1), body)})
            reminder_rule = re.fullmatch(rf"/api/reminder-rules/({ID})", path)
            if reminder_rule:
                return self._json(200, {"rule": self.server.store.update_reminder_rule(
                    reminder_rule.group(1), body)})
            reminder = re.fullmatch(rf"/api/reminders/({ID})", path)
            if reminder:
                return self._json(200, {"reminder": self.server.store.update_reminder(
                    reminder.group(1), body)})
            material = re.fullmatch(rf"/api/materials/documents/({ID})", path)
            if material:
                return self._json(200, {"document": self.server.store.update_material_document(material.group(1), body)})
            material_spec = re.fullmatch(rf"/api/materials/specs/({ID})", path)
            if material_spec:
                return self._json(200, {"spec": self.server.store.update_material_spec(
                    material_spec.group(1), body)})
            credential = re.fullmatch(rf"/api/credentials/({ID})", path)
            if credential:
                return self._json(200, {"credential": self.server.store.update_credential(
                    credential.group(1), body)})
            category = re.fullmatch(r"/api/credentials/categories/([^/]+)", path)
            if category:
                return self._json(200, {"category": self.server.store.rename_credential_category(
                    unquote(category.group(1)), body)})
            usage = re.fullmatch(rf"/api/material-usages/({ID})", path)
            if usage:
                return self._json(200, {"usage": self.server.store.update_site_material_usage(usage.group(1), body)})
            design_ticket = re.fullmatch(rf"/api/sites/({ID})/design-ticket", path)
            if design_ticket:
                return self._json(200, {"design_ticket": self.server.store.update_design_ticket(
                    design_ticket.group(1), body)})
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
