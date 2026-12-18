# Materials extension contract — agreed 2026-11-10

## Confirmed scope / decisions

- One local user; same D-drive SQLite app, no cloud/PMS login integration, inventory purchasing, permissions or approvals.
- User confirmed **按物料汇总冲销，可跨站点**: no mandatory matching to old receipt documents, no same-site origin restriction. Writeoff is a bookkeeping record and NEVER adds to OR subtracts from physical received quantity. Do not impose lot balance or original-paper matching constraints.
- Fiber quantities are **KM (千米)**, e.g. 1.429 KM. Preserve decimals. Other materials need explicit units; unknown historical units must remain unknown.
- One document -> multiple material lines -> multiple site allocations. Paper/pre-audit may exist before project assignment; later bind same site/document IDs. Links between old/new documents are optional references, NOT transfers or quantities.
- Current workflow nodes remain manual and independent. A materials document does NOT auto-complete `materials` node.
- Read-only reviewed source has 5 sheets; do NOT import every sheet as additional receipts. Parent supplies deduplicated pending-review candidates plus all raw source rows in `seed/materials_legacy.json`.

## Persistence / migration

Backend may create `materials.py` helper. Extend Store facade in storage.py; increment real schema to 2, keep old UUIDs, projects/sites/nodes/source_records/attachments and all prior values. Support first init and explicit 1->2 transaction. Check unknown schema before DDL. Do not re-run seed CSV once imported. bootstrap meta reports actual schema version. Existing backup includes new tables automatically via SQLite backup API; no extra files or attachments in this iteration.

Before production migration parent will stop current service, make SQLite backup + attachments snapshot, verify it, and copy updated code. Agents only touch development code/temp fixture databases.

Use exact Decimal arithmetic stored as canonical decimal strings (no scientific notation). Reject bool, NaN/Infinity, excessive precision (>6 decimals) and absurd quantities (>1e9). Zero/unknown allowed only in incomplete draft/review; requested/received lines need quantity >0. Never sum incompatible material/spec/unit groups.

## Data transfer object

Document mutable fields:
```
{
 id: UUID,                    // client UUID on POST makes retry idempotent
 number: "",                 // external original/document number, may be blank in draft
 channel: "pms"|"paper"|"pre_audit"|"unknown",
 mode: "physical"|"writeoff"|"unknown",
 status: "draft"|"requested"|"received"|"voided"|"needs_review",
 date: ""|"YYYY-MM-DD",
 person: "",
 project_id: UUID|null,
 formal_confirmed: false,      // simple recorded fact, not permission/approval process
 notes: "",
 version: integer,            // GET response and required on PATCH
 lines: [{
   id: UUID,
   material_name: "",
   spec: "",
   unit: ""|"KM"|"米"|"个"|"条"|"套"|"架"|"箱"|"kg"|other short string,
   quantity: decimal-string|null,           // requested line amount
   actual_quantity: decimal-string|null,    // physical received; null=full requested, 0=none, positive partial allowed
   allocations: [{id: UUID, site_id: UUID|null, quantity: decimal-string|null}]
 }]
}
```
Response additionally includes `created_at`, `updated_at`, `source_label`, `source_rows` (original sheet/row/cells refs), `issues` string array, `related_documents` light headers and each line's server-derived `allocated_quantity` and `unallocated_quantity` (null when total unknown). Read-only derived fields never enter PATCH. Source metadata persists through edits and voiding.

Same (material_name,spec,unit) grouping is exact trimmed strings, not fuzzy aliases. Do not equate 24芯 vs 24芯光缆 without user editing/confirmation. Parent marks inferred source labels in review issues.

`status=received` means 已领用 for physical, 已冲销 for writeoff. `requested` is only requested, no received amounts. `draft`, `needs_review`, `voided` never enter confirmed quantity summaries.

For requested/received: channel and mode known, >=1 complete line; quantity/name/unit complete. For PMS additionally require selected existing project and `formal_confirmed=true` (user fact '本单关联工程已立项', not guessed from project_id/source labels), nonblank external number. A PMS allocation must belong to its selected target project; users can first bind an unassigned site in the normal editor. Paper/pre-audit can have no project and use unassigned sites. Cross-site writeoff refers to the NEW target site, not original physical origin: no origin matching imposed.

For physical+received, a line's actual received amount is `actual_quantity ?? quantity`, must be between0 and requested quantity (0 explicitly means this line was not collected); positive partial amount is allowed. Other statuses do not count as physical even if actual_quantity is set. Writeoff physical amount is always0. `allocatable_quantity` is this actual amount for physical+received, otherwise requested quantity. Allocation total <= allocatable_quantity, allowing explicitly unallocated remainder. Thus allocations in an already-received physical document represent actual site distribution, never a guessed proportional split; if partial receipt is entered, planned allocations must be corrected to actual amounts. Per-site allocated amount is never more than actual received. This small field is essential: the same REQ number in source includes a24-core received line plus6/12-core explicitly not received lines. Draft allocations can be incomplete; received/requested allocations present need real sites and positive qty. No duplicate site within a line; allocation site existence checked. Incoming line/allocation IDs cannot be stolen from another document/line. Save aggregate transactionally: header+lines+allocations all commit or none. Incomplete drafts are saveable. Empty/no projects never silently substitute all.

No mandatory edit reasons. Edits and voiding recompute summaries; source rows retained. Do not physically delete documents from UI.

Duplicate nonblank number within known channel: do not silently merge or double-create. Return 409 when a second active document uses same channel+number (voided excluded; drafts unknown-channel may be marked duplicate in issues). POST same id returns existing document without duplicate creation. Expected version mismatch ->409 with current version; client keeps draft and presents reload/retry, never overwrites silently.

## HTTP API (same existing Host/Origin/token checks)

GET `/api/materials/bootstrap`
```
{documents:[Document...],summary:{document_count,needs_review_count,unallocated_count,physical_document_count,writeoff_document_count},legacy:{available:bool,imported:bool,source_name:"电子申领单.xls",source_sha256:"",document_count:int,raw_row_count:int}}
```
Full list includes drafts and voided, clients filter locally. Counts are document counts, not mixed-unit quantity totals.

POST `/api/materials/documents` body `{id: clientUUID}` or mutable initial fields; returns 201 `{document:Document}`. Duplicate client id returns existing doc (200/201 okay). Stable IDs in client-created lines/allocations are UUIDs.

GET `/api/materials/documents/{id}` -> `{document:Document}`
PATCH `/api/materials/documents/{id}` -> `{document:Document}`. Expected version required; mutable header optional merge; supplied `lines` is full replacement. No arbitrary file paths, no user SQL.

POST `/api/materials/documents/{id}/links` body `{related_id:UUID}` -> `{document:Document}`. Idempotent optional identity/reference binding only; reject self/unknown target. Must not alter quantities, mode/status or sites. Source/target can differ in site/project because user chose summary writeoff.
POST `/api/materials/documents/{id}/unlink` same body, idempotent remove link.

GET `/api/materials/sites/{site_id}` ->
```
{site_id, summaries:[{material_name,spec,unit,requested_quantity:"...",physical_quantity:"...",writeoff_quantity:"..."}], documents:[Document...], allocations:[{document_id,line_id,site_id,quantity,material_name,spec,unit,number,channel,mode,status,date}]}
```
Site summaries ONLY sum allocations belonging to that site, requested_quantity for `requested`+`received`, physical_quantity ONLY received+physical; writeoff_quantity ONLY received+writeoff. This is separate request/physical/writeoff views, not stock or outstanding balance. Review/draft/voided excluded. Same physical+writeoff aggregate does NOT mean received twice.

GET `/api/materials/export` -> UTF8 BOM CSV, injection-safe like existing export. Include document number/channel/mode/status/date/person/project, material/spec/unit, line total, site and allocation qty, actual physical allocation qty, writeoff allocation qty. A line with no allocations still exports once with unallocated info. Line total may repeat in allocation rows; label/document notes must discourage summing repeated line totals.

POST `/api/materials/import-legacy` body `{}` -> `{imported:bool,already_imported:bool,document_count,raw_row_count}`. Read ONLY fixed APP_DIR/seed/materials_legacy.json (Store knows seed_dir or explicit safe stored path), NEVER path in request. Parent prepared source manifest; import transaction idempotent on source hash, preserve user edits on retries. Different already-imported hash ->409, don't overwrite. This isn't a generic XLS upload/conversion feature.

GET `/api/materials/history` -> `{source:{...},rows:[{id,sheet,row,cells,document_ids:[]}]}` for raw preserved source reference. Optional UI history viewer can show rows relevant to a document; do not treat totals/header rows as new receipts.

Errors: 400 validation, 404 unknown, 409 duplicate/version conflict, 503 SQLITE_BUSY/LOCKED (do not swallow other DB errors); original API 39 regressions remain semantically valid. Bump health version to 0.2.0 after feature.

## Parent-provided legacy JSON

```
{source:{name,sha256,original_path,notes},documents:[{...mutable doc,source_label,source_rows:[{sheet,row,cells}],issues:[]}],raw_records:[{id,sheet,row,cells,document_ids:[]}]}
```
All candidates `status=needs_review`, channel normally unknown unless explicit paper label, mode unknown unless explicit writeoff/physical label; ALWAYS review excluded from confirmed quantities. Unit KM on explicit fiber/core-only label (user confirmed fiber unit); other units empty. Number placeholders 手写/手写单/纸质单 become blank external number with original label in metadata; each placeholder row is a separate candidate. Normal concrete number groups multiple material lines. Same same-number/material/qty duplicate main rows -> one candidate line with both sources and warning, not doubled. Non-primary sheets preserved as reference, not additional receipts. All 5 sheets retained.

## Frontend responsibilities / selectors

Use matching existing navy/blue style and Chinese. New nav `button[data-view=materials]`, full materials page. Search/filter document number/site/material/channel/mode/status, show nonmixed count cards and unallocated/review badges. Existing project multiselect remains working; materials page can reuse it if straightforward, but document formal project and station assignment remain single.

Material editor `dialog#material-drawer`; add/remove material lines and per-line site allocation rows; preserve stable UUIDs. Autosave draft and complete valid record changes after ~600ms, serialize/coalesce same doc writes and update version only after commit, show saved/error/retry. No manual Save button. Explicit selector to declare status 已领用/已冲销 represents recorded business fact, not approval. Errors keep fields. Flush on close/Escape/export/backup; beforeunload warns for pending materials. No automatic page refresh discarding drafts.

Site drawer materials section with `data-testid=site-materials`, summary grouped by material/spec/unit, clear physical vs writeoff columns, related docs click to open. Materials node retains manual status/date. Add action from site to start new document with current site context (can create allocation after line entered). New unassigned site can be created using existing POST /api/sites; after binding project use same site UUID.

May create `static/materials.js` and load before app.js via index.html. Backend static allowlist MUST include `/materials.js` and `/static/materials.js`. JS communicates through provided app API helper/state callbacks rather than business localStorage. No external CDN, no new package installs.

Parent will test production only READ-ONLY after deployment, all fixture creation/update tests use separate test data on8767. Never create test orders in real data directory.
