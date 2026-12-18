"""Material document aggregates, exact quantities and source-preserving migration.

No inventory ledger or approval workflow: physical and writeoff are independent
recorded facts. Every mutation uses the Store's BEGIN IMMEDIATE transaction.
"""
from __future__ import annotations

import csv
import io
import json
import re
import sqlite3
import uuid
from collections import defaultdict
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation


class ValidationError(ValueError):
    """An invalid caller-supplied value (HTTP 400)."""


class ConflictError(ValueError):
    """An optimistic version, external number or import conflict (HTTP 409)."""
    def __init__(self, message, current_version=None):
        super().__init__(message)
        self.current_version = current_version


HEADER_FIELDS = {"number", "channel", "mode", "status", "date", "received_date", "person",
                 "project_id", "formal_confirmed", "notes", "transfer_source"}
LINE_FIELDS = {"id", "material_name", "spec", "unit", "quantity", "actual_quantity", "allocations"}
# An allocation targets exactly one of the site ledger (site_id) or a
# construction site outside that ledger (external_site_name). Both empty means
# the allocation is still unassigned, which existing draft documents may contain.
EXTERNAL_ALLOCATION_FIELDS = (
    ("external_site_name", "台账外站点名称", 200),
    ("external_site_code", "台账外站点编码", 100),
    ("external_site_team", "台账外站点施工队/接收人", 200),
    ("external_site_project", "台账外站点项目名称", 200),
    ("external_site_note", "台账外站点备注", 500),
)
EXTERNAL_ALLOCATION_KEYS = tuple(field for field, _label, _limit
                                 in EXTERNAL_ALLOCATION_FIELDS)
ALLOCATION_FIELDS = {"id", "site_id", "quantity", *EXTERNAL_ALLOCATION_KEYS}
# Added to schema5 in place: the nullable columns let a received allocation be
# handed to a site that is deliberately absent from the site ledger. Site
# summaries, totals, reminders and deletion checks still key only on site_id.
EXTERNAL_ALLOCATION_COLUMNS = tuple((field, "TEXT")
                                    for field in EXTERNAL_ALLOCATION_KEYS)
CHANNELS = ("pms", "paper", "pre_audit", "unknown")
MODES = ("physical", "writeoff", "transfer", "unknown")
STATUSES = ("draft", "requested", "received", "voided", "needs_review", "transfer")
CONFIRMED = ("requested", "received")
MAX_ITEMS = 10000
SPEC_FIELDS = ("name", "spec", "unit")
SPEC_LIMITS = {"name": 200, "spec": 300, "unit": 30}
SPEC_LABELS = {"name": "物料名称", "spec": "规格", "unit": "单位"}
# Canonical material standards supplied by "物料对应表" (49 rows, header excluded).
# Strings are embedded verbatim: spaces such as "96 芯" and units such as "公里"
# are meaningful business data, never normalized or repaired here.
MATERIAL_SPEC_SEED = (
    ('ODF架', '线路侧|开放式|2200×840×300|576芯|FC', '个'),
    ('ODF配件', '束状|线路侧72芯|FC', '个'),
    ('PE实壁管', 'Φ110/90mm', '米'),
    ('地锚石', '无', '块'),
    ('电杆', '水泥杆|13cm|8米', '根'),
    ('电杆', '木电杆|14cm|8米', '根'),
    ('电杆', '水泥杆|19cm|10米', '根'),
    ('电缆挂钩', '25mm', '个'),
    ('电缆挂钩', '35mm', '个'),
    ('电力电缆', '黄绿相间|ZA-RVV 1×16', '米'),
    ('电力电缆', '黄绿相间|ZA-RVV 1×35', '米'),
    ('电力电缆', '黄绿相间|ZA-RVV 1×6', '米'),
    ('镀锌穿钉', '100mm', '个'),
    ('镀锌穿钉', '50mm', '个'),
    ('镀锌钢管', 'Φ50×3m', '根'),
    ('镀锌钢管', 'Φ100×3m', '根'),
    ('镀锌钢绞线', 'B级|7/2.2', '公斤'),
    ('镀锌钢绞线', 'B级|7/2.6', '公斤'),
    ('镀锌铁线', 'Φ1.5mm', '公斤'),
    ('镀锌铁线', 'Φ3.0mm', '公斤'),
    ('光分路器', '盒式|FC|1:8', '个'),
    ('镀锌铁线', 'Φ4.0mm', '公斤'),
    ('光缆', 'G.652D|GYTA|144芯', '公里'),
    ('光缆', 'G.652D|GYTS|12芯', '公里'),
    ('光缆', 'G.652D|GYTS|144芯', '公里'),
    ('光缆', 'G.652D|GYTS|24芯', '公里'),
    ('光缆', 'G.652D|GYTS|48芯', '公里'),
    ('光缆', 'G.652D|GYTS|96芯', '公里'),
    ('光缆', 'G.652D|GYTS|6芯', '公里'),
    ('光缆交接箱', 'SMC|传统型|落地式|576芯|双面', '台'),
    ('光缆交接箱', 'SMC|免跳接型|壁挂式|144芯|单面', '台'),
    ('光缆交接箱', 'SMC|免跳接型|落地式|144芯|单面', '台'),
    ('光缆交接箱', 'SMC|免跳接型|落地式|288芯|单面', '台'),
    ('光缆交接箱', 'SMC|免跳接型|落地式|576芯|双面', '台'),
    ('光缆接头盒', '架空|四进四出|束状|24芯', '个'),
    ('光缆接头盒', '架空|四进四出|束状|48芯', '个'),
    ('光纤分纤箱', 'SMC|壁挂式|无分光器式|24芯|FC', '台'),
    ('光纤分纤箱', 'SMC|抱杆式|无分光器式|24芯|FC', '台'),
    ('硅芯管', 'Φ40/33mm', '米'),
    ('跳纤', 'FC/FC|10m|大圆圆', '根'),
    ('跳纤', 'FC/FC|3m|大圆圆', '根'),
    ('跳纤', 'FC/SC|10m|大方圆', '根'),
    ('跳纤', 'FC/SC|3m|大方圆', '根'),
    ('跳纤', 'SC/SC|15m|大方方', '根'),
    ('跳纤', 'SC/SC|10m|大方方', '根'),
    ('跳纤', 'SC/SC|3m|大方方', '根'),
    ('光缆接头盒', '96 芯', '个'),
    ('光缆接头盒', '144 芯', '个'),
    ('光缆交接箱', 'SMC|免跳接型|落地式|1152芯|双面', '个'),
)
# Kept as a module-level DDL so a fresh database and a migrated database use
# byte-identical definitions. Data rows are inserted only into an empty table.
MATERIAL_SPECS_DDL = """CREATE TABLE IF NOT EXISTS material_specs (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, spec TEXT NOT NULL, unit TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(name,spec,unit))"""


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _text(value, field, limit=1000):
    if not isinstance(value, str) or "\x00" in value or len(value) > limit:
        raise ValidationError(f"{field} 必须是有效文本（最多 {limit} 字符）")
    return value


def _keys(value, fields):
    if not isinstance(value, dict) or not value.keys() <= fields:
        raise ValidationError("对象包含未知字段或不是 JSON 对象")


def _uuid(value, field="ID"):
    if not isinstance(value, str):
        raise ValidationError(f"{field} 必须是 UUID")
    try:
        parsed = uuid.UUID(value)
    except (ValueError, AttributeError) as exc:
        raise ValidationError(f"{field} 必须是 UUID") from exc
    if str(parsed) != value:
        raise ValidationError(f"{field} 必须是标准小写 UUID")
    return value


def _decimal(value):
    """Only decimal strings/JSON integers, never binary floats or bools.

    Limit lexical size before Decimal construction and bounds before formatting,
    so an exponent supplied by a client cannot allocate an enormous string.
    """
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise ValidationError("数量必须是十进制字符串或整数")
    token = str(value)
    if len(token) > 100 or not re.fullmatch(r"[+\-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+\-]?\d+)?", token):
        raise ValidationError("数量格式无效")
    try:
        result = Decimal(token)
    except InvalidOperation as exc:
        raise ValidationError("数量格式无效") from exc
    if not result.is_finite() or result < 0 or result > Decimal("1000000000"):
        raise ValidationError("数量必须在 0 到 1000000000 之间")
    if result.as_tuple().exponent < -6:
        raise ValidationError("数量最多保留 6 位小数")
    return _canonical(result)


def _canonical(value):
    if not value:
        return "0"
    result = format(value, "f")
    return result.rstrip("0").rstrip(".") if "." in result else result


def _list(value, field):
    if not isinstance(value, list) or len(value) > MAX_ITEMS:
        raise ValidationError(f"{field} 必须是数组（最多 {MAX_ITEMS} 条）")
    return value


def _spec_text(value, field, limit):
    """Trimmed, non-empty caller text. NUL and non-strings are never repaired."""
    if not isinstance(value, str) or "\x00" in value:
        raise ValidationError(f"{field} 必须是有效文本（最多 {limit} 字符）")
    value = value.strip()
    if not value:
        raise ValidationError(f"{field} 必填")
    if len(value) > limit:
        raise ValidationError(f"{field} 最多 {limit} 个字符")
    return value


def _allocation_external(alloc, field, label, limit):
    """Optional trimmed external-site text; null/blank become an empty string."""
    value = alloc.get(field)
    if value is None:
        return ""
    if not isinstance(value, str) or "\x00" in value:
        raise ValidationError(f"{label} 必须是有效文本（最多 {limit} 字符）")
    value = value.strip()
    if len(value) > limit:
        raise ValidationError(f"{label} 最多 {limit} 个字符")
    return value


def _seed_material_specs(connection):
    """Insert the canonical rows only when the table is empty.

    The emptiness check and the inserts are part of the caller's transaction, so
    concurrent initialization cannot duplicate rows and a failure rolls back
    both the DDL and every seed row.
    """
    if connection.execute("SELECT 1 FROM material_specs LIMIT 1").fetchone():
        return 0
    now = _now()
    connection.executemany(
        "INSERT INTO material_specs(id,name,spec,unit,created_at,updated_at) "
        "VALUES(?,?,?,?,?,?)",
        [(str(uuid.uuid4()), name, spec, unit, now, now)
         for name, spec, unit in MATERIAL_SPEC_SEED])
    return len(MATERIAL_SPEC_SEED)


def ensure_material_specs(connection):
    """Idempotent schema5 step: create the table, then seed only if it is empty.

    Called for new databases and for every pre-schema5 upgrade. Existing rows in
    material_specs (including a deliberately emptied library) are never touched
    and never reseeded on later opens.
    """
    connection.execute(MATERIAL_SPECS_DDL)
    return _seed_material_specs(connection)


def _ensure_external_allocation_columns(connection):
    """Add the external-site allocation columns to an existing schema5 table.

    Older schema5 databases (and pre-schema5 upgrades) were created without the
    five nullable external-site columns. PRAGMA table_info is the single source
    of truth: every missing column is ALTER TABLE ADD COLUMN'd, and an already
    current table is untouched, so calling this on every startup is idempotent.
    No row is rewritten and schema_version stays 5.
    """
    rows = connection.execute("PRAGMA table_info(material_allocations)").fetchall()
    if not rows:
        # A fresh database gets the complete definition from create_schema.
        return
    existing = {row[1] for row in rows}
    for name, definition in EXTERNAL_ALLOCATION_COLUMNS:
        if name not in existing:
            connection.execute(
                f"ALTER TABLE material_allocations ADD COLUMN {name} {definition}")


def _ensure_material_received_date_column(connection):
    """Add the receipt date to an existing material_documents table in place.

    Older schema5 databases recorded only one date. The new column is additive,
    defaults to an empty string and never rewrites an existing row, so schema 5
    and all existing material records stay untouched.
    """
    rows = connection.execute("PRAGMA table_info(material_documents)").fetchall()
    if not rows:
        return
    if "received_date" not in {row[1] for row in rows}:
        connection.execute(
            "ALTER TABLE material_documents ADD COLUMN received_date TEXT NOT NULL DEFAULT ''")


def _ensure_material_transfer_source_column(connection):
    rows = connection.execute("PRAGMA table_info(material_documents)").fetchall()
    if not rows:
        return
    if "transfer_source" not in {row[1] for row in rows}:
        connection.execute(
            "ALTER TABLE material_documents ADD COLUMN transfer_source TEXT NOT NULL DEFAULT ''")


def create_schema(connection):
    """Executed within the same explicit transaction as the schema version bump."""
    statements = (
        """CREATE TABLE material_documents (
            id TEXT PRIMARY KEY, number TEXT NOT NULL, channel TEXT NOT NULL,
            mode TEXT NOT NULL, status TEXT NOT NULL, date TEXT NOT NULL,
            received_date TEXT NOT NULL DEFAULT '',
            person TEXT NOT NULL, project_id TEXT REFERENCES projects(id),
            formal_confirmed INTEGER NOT NULL, notes TEXT NOT NULL,
            transfer_source TEXT NOT NULL DEFAULT '',
            version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            source_label TEXT NOT NULL, source_rows TEXT NOT NULL, issues TEXT NOT NULL)""",
        """CREATE UNIQUE INDEX material_number_unique ON material_documents(channel,number)
            WHERE channel<>'unknown' AND number<>'' AND status<>'voided'""",
        """CREATE TABLE material_lines (
            id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES material_documents(id),
            position INTEGER NOT NULL, material_name TEXT NOT NULL, spec TEXT NOT NULL,
            unit TEXT NOT NULL, quantity TEXT, actual_quantity TEXT)""",
        """CREATE TABLE material_allocations (
            id TEXT PRIMARY KEY, line_id TEXT NOT NULL REFERENCES material_lines(id) ON DELETE CASCADE,
            position INTEGER NOT NULL, site_id TEXT REFERENCES sites(id), quantity TEXT,
            external_site_name TEXT, external_site_code TEXT, external_site_team TEXT,
            external_site_project TEXT, external_site_note TEXT)""",
        # Ownership survives removal from the current aggregate, preventing ID reuse
        # to smuggle a formerly removed line/allocation into another document.
        """CREATE TABLE material_owned_ids (
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner_id TEXT NOT NULL)""",
        """CREATE TABLE material_links (
            document_id TEXT NOT NULL REFERENCES material_documents(id),
            related_id TEXT NOT NULL REFERENCES material_documents(id),
            PRIMARY KEY(document_id,related_id), CHECK(document_id<related_id))""",
        """CREATE TABLE material_raw_records (
            id TEXT PRIMARY KEY, sheet TEXT NOT NULL, row_number INTEGER NOT NULL,
            cells TEXT NOT NULL, document_ids TEXT NOT NULL)""",
        "CREATE INDEX material_lines_doc_idx ON material_lines(document_id,position)",
        "CREATE INDEX material_allocations_site_idx ON material_allocations(site_id)",
        MATERIAL_SPECS_DDL,
    )
    for statement in statements:
        connection.execute(statement)
    # A new database starts with the same canonical library as a migrated one.
    _seed_material_specs(connection)
    _ensure_external_allocation_columns(connection)
    _ensure_material_received_date_column(connection)
    _ensure_material_transfer_source_column(connection)


class MaterialsMixin:
    """Public Store facade. Connections and transaction primitives come from Store."""

    def _material_document(self, connection, identifier):
        row = connection.execute("SELECT * FROM material_documents WHERE id=?", (identifier,)).fetchone()
        if row is None:
            raise KeyError(identifier)
        doc = dict(row)
        doc["formal_confirmed"] = bool(doc["formal_confirmed"])
        for key in ("source_rows", "issues"):
            doc[key] = json.loads(doc[key])
        doc["lines"] = []
        for item in connection.execute("SELECT * FROM material_lines WHERE document_id=? ORDER BY position,id", (identifier,)):
            ln = {key: item[key] for key in ("id", "material_name", "spec", "unit", "quantity", "actual_quantity")}
            ln["allocations"] = [{**{key: a[key] for key in ("id", "site_id", "quantity")},
                                  **{key: ("" if a[key] is None else a[key])
                                     for key in EXTERNAL_ALLOCATION_KEYS}}
                                 for a in connection.execute(
                "SELECT * FROM material_allocations WHERE line_id=? ORDER BY position,id", (ln["id"],))]
            allocated = sum((Decimal(a["quantity"]) for a in ln["allocations"] if a["quantity"] is not None), Decimal(0))
            ln["allocated_quantity"] = _canonical(allocated)
            cap = self._material_cap(doc, ln)
            ln["allocatable_quantity"] = cap
            ln["unallocated_quantity"] = None if cap is None else _canonical(Decimal(cap) - allocated)
            doc["lines"].append(ln)
        doc["related_documents"] = [dict(item) for item in connection.execute("""SELECT id,number,channel,mode,status,date,received_date,project_id
            FROM material_documents WHERE id IN (
            SELECT related_id FROM material_links WHERE document_id=? UNION
            SELECT document_id FROM material_links WHERE related_id=?) ORDER BY created_at,id""", (identifier, identifier))]
        return doc

    def get_material_document(self, identifier):
        with self._connect() as connection:
            connection.execute("BEGIN")
            return self._material_document(connection, identifier)

    @staticmethod
    def _material_ownership(connection, identifier, kind, owner):
        row = connection.execute("SELECT kind,owner_id FROM material_owned_ids WHERE id=?", (identifier,)).fetchone()
        if row and (row["kind"] != kind or row["owner_id"] != owner):
            raise ValidationError("物料行或分配 ID 已属于其他单据/物料行")

    @staticmethod
    def _material_cap(doc, ln):
        if doc["mode"] == "physical" and doc["status"] == "received" and ln["actual_quantity"] is not None:
            return ln["actual_quantity"]
        return ln["quantity"]

    def _validate_material(self, connection, doc):
        for key in ("number", "person"):
            doc[key] = _text(doc[key], key).strip()
        doc["notes"] = _text(doc["notes"], "notes", 100000)
        doc.setdefault("transfer_source", "")
        doc["transfer_source"] = _text(doc["transfer_source"], "transfer_source", 200).strip()
        for field, options in (("channel", CHANNELS), ("mode", MODES), ("status", STATUSES)):
            if not isinstance(doc[field], str) or doc[field] not in options:
                raise ValidationError(f"未知的 {field}")
        doc.setdefault("received_date", "")
        _text(doc["date"], "date", 10)
        _text(doc["received_date"], "received_date", 10)
        for label, value in (("日期", doc["date"]), ("领回实物日期", doc["received_date"])):
            if value:
                try:
                    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
                        raise ValueError()
                    date.fromisoformat(value)
                except ValueError as exc:
                    raise ValidationError(f"{label}格式必须是有效的 YYYY-MM-DD") from exc
        if doc["received_date"] and doc["date"] and doc["received_date"] < doc["date"]:
            raise ValidationError("领回实物日期不能早于单据日期")
        if not isinstance(doc["formal_confirmed"], bool):
            raise ValidationError("formal_confirmed 必须是布尔值")
        if doc["project_id"] is not None:
            _uuid(doc["project_id"], "项目ID")
            if not connection.execute("SELECT 1 FROM projects WHERE id=?", (doc["project_id"],)).fetchone():
                raise ValidationError("项目不存在")
        complete = doc["status"] in CONFIRMED
        if complete:
            if doc["channel"] == "unknown" or doc["mode"] == "unknown" or not doc["lines"]:
                raise ValidationError("已申领/已领用单据需明确渠道、方式和物料行")
            if doc["channel"] == "pms" and (not doc["project_id"] or not doc["formal_confirmed"] or not doc["number"]):
                raise ValidationError("PMS单据需选择项目、记录已立项事实并填写外部单号")
        seen_ids = {doc["id"]}
        clean_lines = []
        for ln in _list(doc["lines"], "lines"):
            _keys(ln, LINE_FIELDS)
            identifier = _uuid(ln.get("id"), "物料行ID")
            if identifier in seen_ids:
                raise ValidationError("行/分配ID重复")
            seen_ids.add(identifier)
            self._material_ownership(connection, identifier, "line", doc["id"])
            clean = {"id": identifier}
            for key, limit in (("material_name",1000), ("spec",1000), ("unit",32)):
                clean[key] = _text(ln.get(key, ""), key, limit).strip()
                if key == "unit" and any(ord(char) < 32 or ord(char) == 127 for char in clean[key]):
                    raise ValidationError("单位必须是简短的可显示文本")
            clean["quantity"] = _decimal(ln.get("quantity"))
            clean["actual_quantity"] = _decimal(ln.get("actual_quantity"))
            if clean["actual_quantity"] is not None and clean["quantity"] is not None and Decimal(clean["actual_quantity"]) > Decimal(clean["quantity"]):
                raise ValidationError("实领数量不能超过申领数量")
            if complete and (not clean["material_name"] or not clean["unit"] or clean["quantity"] is None or Decimal(clean["quantity"]) <= 0):
                raise ValidationError("已申领/已领用物料行需名称、单位和正数量")
            clean["allocations"] = []
            seen_sites, total = set(), Decimal(0)
            for alloc in _list(ln.get("allocations", []), "allocations"):
                _keys(alloc, ALLOCATION_FIELDS)
                aid = _uuid(alloc.get("id"), "分配ID")
                if aid in seen_ids:
                    raise ValidationError("行/分配ID重复")
                seen_ids.add(aid)
                self._material_ownership(connection, aid, "allocation", identifier)
                site_id = alloc.get("site_id")
                external = {field: _allocation_external(alloc, field, label, limit)
                            for field, label, limit in EXTERNAL_ALLOCATION_FIELDS}
                external_name = external["external_site_name"]
                if site_id is not None and external_name:
                    raise ValidationError("分配行必须选择台账站点或填写台账外站点名称，二选一")
                if site_id is not None:
                    if any(external.values()):
                        raise ValidationError("台账站点分配行不能填写台账外站点信息，外部站点字段必须为空")
                    _uuid(site_id, "站点ID")
                    site = connection.execute("SELECT project_id FROM sites WHERE id=?", (site_id,)).fetchone()
                    if site is None:
                        raise ValidationError("分配站点不存在")
                    if site_id in seen_sites:
                        raise ValidationError("同一物料行不能重复分配同一站点")
                    seen_sites.add(site_id)
                    if doc["channel"] == "pms" and doc["project_id"] is not None and site["project_id"] != doc["project_id"]:
                        raise ValidationError("PMS分配站点必须属于本单所选项目")
                elif not external_name and any(external.values()):
                    # Site and name are both blank only for a still-unassigned
                    # allocation; partial external metadata may not stand alone.
                    raise ValidationError("填写台账外站点信息时必须填写台账外站点名称")
                qty = _decimal(alloc.get("quantity"))
                if complete and ((site_id is None and not external_name) or qty is None or Decimal(qty) <= 0):
                    raise ValidationError("已申领/已领用分配需选择台账站点或填写台账外站点名称，并填写正数量")
                if qty is not None:
                    total += Decimal(qty)
                clean["allocations"].append({"id": aid, "site_id": site_id, "quantity": qty, **external})
            cap = self._material_cap(doc, clean)
            if cap is not None and total > Decimal(cap):
                raise ValidationError("站点分配合计不能超过本行可分配数量（实际领用或申领数量）")
            clean_lines.append(clean)
        doc["lines"] = clean_lines
        if doc["number"] and doc["channel"] != "unknown" and doc["status"] != "voided":
            if connection.execute("SELECT 1 FROM material_documents WHERE id<>? AND channel=? AND number=? AND status<>'voided'",
                                  (doc["id"], doc["channel"], doc["number"])).fetchone():
                raise ConflictError("同渠道外部单号已存在，请打开原单或核对单号")
        return doc

    def _save_material(self, connection, doc, *, creating=False):
        self._validate_material(connection, doc)
        if creating:
            connection.execute("""INSERT INTO material_documents
                (id,number,channel,mode,status,date,received_date,person,project_id,formal_confirmed,notes,transfer_source,version,
                 created_at,updated_at,source_label,source_rows,issues) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (doc["id"], *(doc[key] for key in ("number","channel","mode","status","date","received_date","person","project_id","formal_confirmed","notes","transfer_source","version","created_at","updated_at","source_label")), _json(doc["source_rows"]), _json(doc["issues"])))
        else:
            fields = sorted(HEADER_FIELDS) + ["version", "updated_at"]
            connection.execute("UPDATE material_documents SET " + ",".join(key + "=?" for key in fields) + " WHERE id=?",
                               (*(doc[key] for key in fields), doc["id"]))
            connection.execute("DELETE FROM material_lines WHERE document_id=?", (doc["id"],))
        for position, ln in enumerate(doc["lines"]):
            connection.execute("INSERT OR IGNORE INTO material_owned_ids VALUES(?,?,?)", (ln["id"], "line", doc["id"]))
            connection.execute("INSERT INTO material_lines VALUES(?,?,?,?,?,?,?,?)", (ln["id"], doc["id"], position, ln["material_name"], ln["spec"], ln["unit"], ln["quantity"], ln["actual_quantity"]))
            for index, alloc in enumerate(ln["allocations"]):
                connection.execute("INSERT OR IGNORE INTO material_owned_ids VALUES(?,?,?)", (alloc["id"], "allocation", ln["id"]))
                connection.execute(
                    "INSERT INTO material_allocations"
                    "(id,line_id,position,site_id,quantity,external_site_name,"
                    "external_site_code,external_site_team,external_site_project,"
                    "external_site_note) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (alloc["id"], ln["id"], index, alloc["site_id"], alloc["quantity"],
                     *(alloc[field] for field in EXTERNAL_ALLOCATION_KEYS)))
        self._touch(connection)
        return self._material_document(connection, doc["id"])

    @staticmethod
    def _new_material(identifier):
        now = _now()
        return {"id":identifier, "number":"", "channel":"unknown", "mode":"unknown", "status":"draft",
                "date":date.today().isoformat(), "received_date":"", "transfer_source":"", "person":"", "project_id":None,
                "formal_confirmed":False, "notes":"", "version":1,
                "created_at":now, "updated_at":now, "lines":[], "source_label":"", "source_rows":[], "issues":[]}

    def create_material_document(self, payload):
        _keys(payload, HEADER_FIELDS | {"id", "lines"})
        identifier = _uuid(payload.get("id"), "单据ID")
        with self._write() as connection:
            if connection.execute("SELECT 1 FROM material_documents WHERE id=?", (identifier,)).fetchone():
                return self._material_document(connection, identifier)
            doc = self._new_material(identifier)
            doc.update(payload)
            return self._save_material(connection, doc, creating=True)

    def update_material_document(self, identifier, payload):
        _keys(payload, HEADER_FIELDS | {"lines", "version"})
        version = payload.get("version")
        if type(version) is not int or version < 1:
            raise ValidationError("必须提供正整数 version")
        with self._write() as connection:
            doc = self._material_document(connection, identifier)
            return self._save_material_patch(connection, doc, payload)

    def _save_material_patch(self, connection, doc, payload):
        """Shared single-document PATCH pipeline, callable inside a transaction.

        The caller already loaded the aggregate; this enforces the optimistic
        version, strips response-only derived values, merges the patch, then
        reuses the full aggregate validation in _save_material.
        """
        if doc["version"] != payload["version"]:
            raise ConflictError("单据已被其他页面更新，请保留草稿并重新载入", doc["version"])
        # Derived values are response-only; retained lines become mutable DTOs.
        for ln in doc["lines"]:
            for field in ("allocated_quantity", "allocatable_quantity", "unallocated_quantity"):
                ln.pop(field)
        doc.update(payload)
        doc["version"] += 1
        doc["updated_at"] = _now()
        return self._save_material(connection, doc)

    @staticmethod
    def _bulk_document_ids(doc_ids):
        """Deduplicate a batch of document ids while preserving caller order."""
        if not isinstance(doc_ids, list) or not doc_ids:
            raise ValidationError("请选择要批量修改的物资单据")
        if len(doc_ids) > MAX_ITEMS:
            raise ValidationError("一次最多修改10000个物资单据")
        unique = []
        for doc_id in doc_ids:
            try:
                _uuid(doc_id, "单据ID")
            except ValidationError:
                raise ValidationError("物资单据不存在") from None
            if doc_id not in unique:
                unique.append(doc_id)
        return unique

    def bulk_set_status(self, doc_ids, status):
        """Set the same status on many documents, one isolated PATCH each.

        Each document runs through exactly the single-document PATCH validation
        (quantities, allocations, confirmation rules) inside its own savepoint.
        A failing document is rolled back alone and reported with its reason, so
        it never blocks documents that already succeeded in the same transaction.
        """
        unique = self._bulk_document_ids(doc_ids)
        if not isinstance(status, str) or status not in STATUSES:
            raise ValidationError("未知的单据状态")
        updated, failed = [], []
        with self._write() as connection:
            for identifier in unique:
                connection.execute("SAVEPOINT bulk_status_document")
                try:
                    doc = self._material_document(connection, identifier)
                    self._save_material_patch(connection, doc,
                                              {"version": doc["version"], "status": status})
                except ValidationError as exc:
                    connection.execute("ROLLBACK TO bulk_status_document")
                    failed.append({"id": identifier, "reason": str(exc)})
                except ConflictError as exc:
                    connection.execute("ROLLBACK TO bulk_status_document")
                    failed.append({"id": identifier, "reason": str(exc)})
                except KeyError:
                    connection.execute("ROLLBACK TO bulk_status_document")
                    failed.append({"id": identifier, "reason": "物资单据不存在"})
                except sqlite3.Error:
                    connection.execute("ROLLBACK TO bulk_status_document")
                    failed.append({"id": identifier,
                                   "reason": "单据写入本地数据库失败，请重试"})
                else:
                    updated.append(identifier)
                finally:
                    connection.execute("RELEASE bulk_status_document")
        return {"updated": updated, "failed": failed}

    def _change_material_link(self, identifier, related_id, remove):
        _uuid(related_id, "关联单据ID")
        if identifier == related_id:
            raise ValidationError("单据不能关联自身")
        with self._write() as connection:
            self._material_document(connection, identifier)
            self._material_document(connection, related_id)
            first, second = sorted((identifier, related_id))
            if remove:
                cursor = connection.execute("DELETE FROM material_links WHERE document_id=? AND related_id=?", (first, second))
            else:
                cursor = connection.execute("INSERT OR IGNORE INTO material_links VALUES(?,?)", (first, second))
            if cursor.rowcount:
                # Links are separate identity references; do not invalidate an
                # in-flight aggregate PATCH or change either document's quantities.
                self._touch(connection)
            return self._material_document(connection, identifier)

    def link_material_documents(self, identifier, related_id):
        return self._change_material_link(identifier, related_id, False)

    def unlink_material_documents(self, identifier, related_id):
        return self._change_material_link(identifier, related_id, True)

    @staticmethod
    def _delete_document_ids(doc_ids):
        if not isinstance(doc_ids, list) or not doc_ids:
            raise ValidationError("请选择要删除的物资单据")
        if len(doc_ids) > MAX_ITEMS:
            raise ValidationError("一次最多删除10000个物资单据")
        unique = []
        for doc_id in doc_ids:
            try:
                _uuid(doc_id, "单据ID")
            except ValidationError:
                raise ValidationError("物资单据不存在") from None
            if doc_id not in unique:
                unique.append(doc_id)
        return unique

    @staticmethod
    def _check_delete_documents(connection, doc_ids):
        placeholders = ",".join("?" for _ in doc_ids)
        found = {row[0] for row in connection.execute(
            f"SELECT id FROM material_documents WHERE id IN ({placeholders})", doc_ids)}
        if len(found) != len(doc_ids):
            raise ValidationError("物资单据不存在")

    def check_delete_documents(self, doc_ids):
        """Validate a document deletion without writing or creating a backup."""
        unique = self._delete_document_ids(doc_ids)
        with self._connect() as connection:
            connection.execute("BEGIN")
            self._check_delete_documents(connection, unique)
        return unique

    def delete_documents(self, doc_ids):
        """Delete documents with their lines, allocations and links atomically.

        material_owned_ids is deliberately retained as a tombstone so a removed
        line/allocation ID can never be reused by another document. Raw source
        rows remain; only their document_ids references are pruned.
        """
        unique = self._delete_document_ids(doc_ids)
        removal = set(unique)
        with self._write() as connection:
            self._check_delete_documents(connection, unique)
            placeholders = ",".join("?" for _ in unique)
            connection.execute(
                f"DELETE FROM material_links WHERE document_id IN ({placeholders}) "
                f"OR related_id IN ({placeholders})", unique + unique)
            connection.execute(
                "DELETE FROM material_allocations WHERE line_id IN "
                f"(SELECT id FROM material_lines WHERE document_id IN ({placeholders}))",
                unique)
            connection.execute(
                f"DELETE FROM material_lines WHERE document_id IN ({placeholders})",
                unique)
            connection.execute(
                f"DELETE FROM material_documents WHERE id IN ({placeholders})", unique)
            for row in connection.execute(
                    "SELECT id,document_ids FROM material_raw_records"):
                try:
                    refs = json.loads(row["document_ids"])
                except (TypeError, ValueError):
                    continue
                if not isinstance(refs, list):
                    continue
                kept = [ref for ref in refs if ref not in removal]
                if kept != refs:
                    connection.execute(
                        "UPDATE material_raw_records SET document_ids=? WHERE id=?",
                        (_json(kept), row["id"]))
            self._touch(connection)
        return {"deleted": unique}

    def material_site_summary(self, site_id):
        with self._connect() as connection:
            connection.execute("BEGIN")
            self._require_site(connection, site_id)
            rows = [dict(row) for row in connection.execute("""SELECT d.id document_id,l.id line_id,a.site_id,a.quantity,
                l.material_name,l.spec,l.unit,d.number,d.channel,d.mode,d.status,d.date,d.received_date
                FROM material_allocations a JOIN material_lines l ON l.id=a.line_id
                JOIN material_documents d ON d.id=l.document_id WHERE a.site_id=?
                ORDER BY d.created_at,d.id,l.position,a.position""", (site_id,))]
            quantities = defaultdict(lambda: {key: Decimal(0) for key in ("requested_quantity", "physical_quantity", "writeoff_quantity")})
            for row in rows:
                if row["status"] not in CONFIRMED or row["quantity"] is None:
                    continue
                group = quantities[(row["material_name"], row["spec"], row["unit"])]
                group["requested_quantity"] += Decimal(row["quantity"])
                if row["status"] == "received":
                    if row["mode"] == "physical":
                        group["physical_quantity"] += Decimal(row["quantity"])
                    elif row["mode"] == "writeoff":
                        group["writeoff_quantity"] += Decimal(row["quantity"])
            return {"site_id": site_id, "summaries": [{"material_name":key[0], "spec":key[1], "unit":key[2],
                    **{name:_canonical(value) for name,value in values.items()}} for key,values in sorted(quantities.items())],
                    "documents": [self._material_document(connection, identifier) for identifier in dict.fromkeys(r["document_id"] for r in rows)],
                    "allocations":rows}

    @staticmethod
    def _material_spec_row(row):
        return {key: row[key] for key in
                ("id", "name", "spec", "unit", "created_at", "updated_at")}

    def list_material_specs(self):
        with self._connect() as connection:
            connection.execute("BEGIN")
            return [self._material_spec_row(row) for row in connection.execute(
                "SELECT id,name,spec,unit,created_at,updated_at FROM material_specs "
                "ORDER BY name COLLATE NOCASE, spec, unit, id")]

    @staticmethod
    def _validate_material_spec(payload, *, partial=False):
        _keys(payload, set(SPEC_FIELDS))
        values = {}
        for field in SPEC_FIELDS:
            if field in payload:
                values[field] = _spec_text(payload[field], SPEC_LABELS[field],
                                           SPEC_LIMITS[field])
            elif not partial:
                raise ValidationError(f"{SPEC_LABELS[field]} 必填")
        if partial and not values:
            raise ValidationError("至少提供一个可修改字段")
        return values

    def create_material_spec(self, payload):
        values = self._validate_material_spec(payload)
        identifier, now = str(uuid.uuid4()), _now()
        with self._write() as connection:
            if connection.execute("SELECT 1 FROM material_specs WHERE name=? AND spec=? "
                                  "AND unit=?", (values["name"], values["spec"],
                                                 values["unit"])).fetchone():
                raise ConflictError("物料标准已存在")
            try:
                connection.execute("INSERT INTO material_specs"
                                   "(id,name,spec,unit,created_at,updated_at) "
                                   "VALUES(?,?,?,?,?,?)", (identifier, values["name"],
                                                           values["spec"], values["unit"], now, now))
            except sqlite3.IntegrityError as exc:
                # The UNIQUE constraint is the concurrency guard; it still fails
                # atomically instead of returning a partial write.
                raise ConflictError("物料标准已存在") from exc
            self._touch(connection)
        return {"id": identifier, "name": values["name"], "spec": values["spec"],
                "unit": values["unit"], "created_at": now, "updated_at": now}

    def update_material_spec(self, identifier, payload):
        _text(identifier, "标准ID", 200)
        values = self._validate_material_spec(payload, partial=True)
        with self._write() as connection:
            row = connection.execute("SELECT * FROM material_specs WHERE id=?",
                                     (identifier,)).fetchone()
            if row is None:
                raise KeyError(identifier)
            merged = {field: values.get(field, row[field]) for field in SPEC_FIELDS}
            if connection.execute("SELECT 1 FROM material_specs WHERE id<>? AND name=? "
                                  "AND spec=? AND unit=?", (identifier, merged["name"],
                                                            merged["spec"], merged["unit"])).fetchone():
                raise ConflictError("物料标准已存在")
            try:
                connection.execute("UPDATE material_specs SET name=?,spec=?,unit=?,"
                                   "updated_at=? WHERE id=?",
                                   (merged["name"], merged["spec"], merged["unit"],
                                    _now(), identifier))
            except sqlite3.IntegrityError as exc:
                raise ConflictError("物料标准已存在") from exc
            self._touch(connection)
            return self._material_spec_row(connection.execute(
                "SELECT id,name,spec,unit,created_at,updated_at FROM material_specs "
                "WHERE id=?", (identifier,)).fetchone())

    def delete_material_spec(self, identifier):
        _text(identifier, "标准ID", 200)
        with self._write() as connection:
            row = connection.execute("SELECT * FROM material_specs WHERE id=?",
                                     (identifier,)).fetchone()
            if row is None:
                raise KeyError(identifier)
            # Any retained line in a draft, confirmed or voided document is still
            # historical evidence: never delete a standard it depends on.
            if connection.execute("SELECT 1 FROM material_lines WHERE TRIM(material_name)=? "
                                  "AND TRIM(spec)=? AND TRIM(unit)=? LIMIT 1",
                                  (row["name"], row["spec"], row["unit"])).fetchone():
                raise ConflictError("该标准已被物料明细使用，不能删除")
            connection.execute("DELETE FROM material_specs WHERE id=?", (identifier,))
            self._touch(connection)
        return {"deleted": True}

    def _legacy_path(self):
        return self._materials_seed_path

    def _legacy_manifest(self):
        path = self._legacy_path()
        try:
            # The path is fixed at Store initialization, never taken from HTTP.
            return json.loads(path.read_text(encoding="utf-8-sig"))
        except (OSError, UnicodeError, json.JSONDecodeError) as exc:
            raise ValidationError("历史物资清单不可读取") from exc

    def _legacy_info(self, connection):
        imported = self._meta(connection, "materials_legacy")
        available = self._legacy_path().is_file()
        source = imported or {}
        if not imported and available:
            manifest = self._legacy_manifest()
            source = {"source_name": manifest.get("source", {}).get("name", "电子申领单.xls"),
                      "source_sha256": manifest.get("source", {}).get("sha256", ""),
                      "document_count":len(manifest.get("documents", [])), "raw_row_count":len(manifest.get("raw_records", []))}
        return {"available":available, "imported":bool(imported), "source_name":source.get("source_name", "电子申领单.xls"),
                "source_sha256":source.get("source_sha256", ""), "document_count":source.get("document_count", 0),
                "raw_row_count":source.get("raw_row_count", 0)}

    def materials_bootstrap(self):
        with self._connect() as connection:
            connection.execute("BEGIN")
            docs = [self._material_document(connection, row[0]) for row in connection.execute("SELECT id FROM material_documents ORDER BY created_at,id")]
            active = [doc for doc in docs if doc["status"] != "voided"]
            return {"documents":docs, "summary":{
                "document_count":len(docs), "needs_review_count":sum(d["status"] == "needs_review" for d in docs),
                "unallocated_count":sum(any(ln["unallocated_quantity"] is None or Decimal(ln["unallocated_quantity"]) > 0 or
                    any(a["site_id"] is None and not a["external_site_name"] for a in ln["allocations"]) for ln in d["lines"]) for d in active),
                "physical_document_count":sum(d["mode"] == "physical" for d in active),
                "writeoff_document_count":sum(d["mode"] == "writeoff" for d in active)}, "legacy":self._legacy_info(connection)}

    def import_materials_legacy(self, payload):
        _keys(payload, set())
        manifest = self._legacy_manifest()
        _keys(manifest, {"source", "documents", "raw_records"})
        source = manifest.get("source")
        if not isinstance(source, dict):
            raise ValidationError("历史清单缺少来源")
        name = _text(source.get("name", ""), "来源名称")
        digest = source.get("sha256")
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", digest):
            raise ValidationError("历史清单来源哈希无效")
        digest = digest.lower()
        candidates = _list(manifest.get("documents"), "documents")
        raw_records = _list(manifest.get("raw_records"), "raw_records")
        with self._write() as connection:
            previous = self._meta(connection, "materials_legacy")
            if previous:
                if previous["source_sha256"] != digest:
                    raise ConflictError("已经导入不同来源哈希的历史物资清单，未覆盖现有数据")
                return {"imported":False, "already_imported":True, "document_count":previous["document_count"], "raw_row_count":previous["raw_row_count"]}
            identifiers = set()
            for candidate in candidates:
                _keys(candidate, HEADER_FIELDS | {"id", "lines", "source_label", "source_rows", "issues"})
                identifier = _uuid(candidate.get("id"), "历史单据ID")
                if identifier in identifiers or connection.execute("SELECT 1 FROM material_documents WHERE id=?", (identifier,)).fetchone():
                    raise ConflictError("历史清单单据ID与现有记录冲突")
                identifiers.add(identifier)
                doc = self._new_material(identifier)
                doc.update(candidate)
                # Legacy records can never silently become confirmed receipts.
                doc["status"] = "needs_review"
                doc["source_label"] = _text(doc["source_label"], "来源标签", 10000)
                _list(doc["source_rows"], "source_rows")
                for issue in _list(doc["issues"], "issues"):
                    _text(issue, "来源问题", 10000)
                self._save_material(connection, doc, creating=True)
            for raw in raw_records:
                _keys(raw, {"id", "sheet", "row", "cells", "document_ids"})
                rid = _uuid(raw.get("id"), "来源行ID")
                sheet = _text(raw.get("sheet"), "来源表")
                row = raw.get("row")
                if type(row) is not int or row < 1:
                    raise ValidationError("来源行号无效")
                refs = _list(raw.get("document_ids", []), "document_ids")
                if any(ref not in identifiers for ref in refs):
                    raise ValidationError("来源行关联未知历史单据")
                # Preserve original JSON cells, including blank/number/header rows.
                connection.execute("INSERT INTO material_raw_records VALUES(?,?,?,?,?)", (rid, sheet, row, _json(raw.get("cells")), _json(refs)))
            info = {"source_name":name, "source_sha256":digest, "document_count":len(candidates), "raw_row_count":len(raw_records), "source":source}
            self._set_meta(connection, "materials_legacy", info)
            self._touch(connection)
            return {"imported":True, "already_imported":False, "document_count":len(candidates), "raw_row_count":len(raw_records)}

    def materials_history(self):
        with self._connect() as connection:
            connection.execute("BEGIN")
            imported = self._meta(connection, "materials_legacy") or {}
            return {"source":imported.get("source", {}), "rows":[{"id":r["id"], "sheet":r["sheet"], "row":r["row_number"],
                "cells":json.loads(r["cells"]), "document_ids":json.loads(r["document_ids"])} for r in connection.execute("SELECT * FROM material_raw_records ORDER BY rowid")]}

    def export_materials_csv(self, doc_ids=None):
        with self._connect() as connection:
            connection.execute("BEGIN")
            projects = {r["id"]:r["name"] for r in connection.execute("SELECT id,name FROM projects")}
            sites = {r["id"]:r["name"] for r in connection.execute("SELECT id,name FROM sites")}
            docs = [self._material_document(connection, r[0]) for r in connection.execute("SELECT id FROM material_documents ORDER BY created_at,id")]
        if doc_ids is not None:
            by_id = {doc["id"]: doc for doc in docs}
            docs = [by_id[doc_id] for doc_id in doc_ids if doc_id in by_id]
        stream = io.StringIO(newline="")
        stream.write("\ufeff")
        writer = csv.writer(stream)
        writer.writerow(["单据ID", "单号", "渠道", "方式", "状态", "单据日期", "领回实物日期", "调拨来源", "经办人", "项目", "物料", "规格", "单位",
                         "行申领总量（分配行会重复，禁止累加）", "站点", "外部站点名称", "外部站点编码",
                         "外部站点施工队/接收人", "外部站点项目名称", "外部站点备注", "分配数量",
                         "实际领用分配数量", "冲销分配数量", "未分配数量（行级，禁止重复累加）", "备注",
                         "行实领总量（空值表示同申领，仅实物已领用生效，禁止重复累加）", "行可分配总量（禁止重复累加）"])
        def safe(value):
            value = "" if value is None else str(value)
            return "'" + value if value.lstrip().startswith(("=", "+", "-", "@")) or value.startswith(("\t", "\r", "\n")) else value
        for doc in docs:
            for ln in doc["lines"] or [{"material_name":"", "spec":"", "unit":"", "quantity":None, "actual_quantity":None, "allocatable_quantity":None, "allocations":[], "unallocated_quantity":None}]:
                for allocation in ln["allocations"] or [{"site_id":None, "quantity":None,
                                                         **{field: "" for field in EXTERNAL_ALLOCATION_KEYS}}]:
                    physical = (allocation["quantity"] or "0") if doc["status"] == "received" and doc["mode"] == "physical" else "0"
                    writeoff = (allocation["quantity"] or "0") if doc["status"] == "received" and doc["mode"] == "writeoff" else "0"
                    writer.writerow([safe(x) for x in (doc["id"], doc["number"], doc["channel"], doc["mode"], doc["status"], doc["date"], doc["received_date"], doc.get("transfer_source", ""), doc["person"],
                        projects.get(doc["project_id"], ""), ln["material_name"], ln["spec"], ln["unit"], ln["quantity"], sites.get(allocation["site_id"], ""),
                        *(allocation[field] for field in EXTERNAL_ALLOCATION_KEYS),
                        allocation["quantity"], physical, writeoff, ln["unallocated_quantity"], doc["notes"], ln["actual_quantity"], ln["allocatable_quantity"])])
        return stream.getvalue()
