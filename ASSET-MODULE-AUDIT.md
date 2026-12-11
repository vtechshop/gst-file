# Asset Management & Maintenance — Audit

**STATUS: READ-ONLY AUDIT COMPLETE. Nothing changed** — no code, no DB, no migration, no branch, no deploy. `git status` is byte-identical to session start, HEAD still `6a7267b`.

---

## 1. What already exists and we reuse (big win — most plumbing is free)

| Need | Existing thing | Verdict |
|---|---|---|
| Multi-tenant + employee permissions | `server/src/middleware/access.js` → `req.accountOwnerId`, `shared/access-modules.js` | **Reuse.** Add 1 module key. |
| REST API for new tables | `server/src/routes/generic.js` `TABLES` registry (column allow-list, filters, author scoping) | **Reuse.** ~10 lines per table. |
| Own numbering book (AST-#####) | `reserveDocumentNumberOn` + `profiles.document_series_sequences` + `DEFAULT_DOCUMENT_FORMATS` | **Reuse.** Transaction-safe, tenant-configurable. |
| Auto-create from a purchase | `server/src/services/warranty-sync.js` — idempotent register sync inside the save transaction | **Exact template.** Same identity problem too (line ids change on every save). |
| Due / expiry reminders | Derived-on-read: `warranty_until`, cheque `OVERDUE`; `client/js/pages/cheque-calendar.js` + `/reports/cheques` | **Reuse pattern** for PM due dates. |
| Asset location | `stock_locations` (default, code, active) | **Reuse — do not build asset_locations.** |
| Serial / physical unit | `stock_serials` (per-unit, status, location) | **Link to it**, don't copy. |
| Service vendor / AMC provider | `vendors` | Reuse. |
| Repair money | `expenses` + `expense_categories` (a "Maintenance" category is already seeded) | Reuse — see risk 2. |
| Excel reports | `POST /reports/workbook` (generic multi-sheet) | **Reuse.** Zero new export code. |
| Change history | `document_audit_log` + `writeAudit()` | Reuse. |

## 2. Missing — must be built

- **No asset anything.** Grep for `asset_` / `depreciat` / `amc` / `maintenance` across code, schema and migrations: **zero hits** except the seeded "Maintenance" expense-category name. Clean slate, no half-built version to reconcile.
- No depreciation engine, no book value, no SLM/WDV, no asset category.
- No maintenance / service-history table, no PM schedule.
- **No scheduler and no email/SMS at all** — no cron, no `node-cron`, no mailer anywhere in `server/src`. Reminders can only be *in-app, seen when a page is opened.*
- No employee master. `employee_accounts` is a **login** table (owner + permissions), not HR. "Assigned to" has nowhere to point today.
- No custody-transfer ledger for non-stock items (`stock_transfers` is product+quantity).
- No disposal / write-off / gain-loss.
- `payments.invoice_type` is a hard `CHECK (… 'b2b','b2c','purchase','purchase_order')` — a maintenance bill **cannot** use `payments` without altering that constraint.
- `/uploads` serves `POST /image` only — asset photos work, service-bill **PDFs do not**.

## 3. Duplicate-feature risks (all real)

1. **"Warranty" means two different things.** `warranties` is a **sales-side** register — `customer_name NOT NULL`, `invoice_type` b2b/b2c, `WAR-#####` book, `uq_warranties_invoice_item`. An asset warranty is **purchase-side**. Extending that table corrupts the warranty list and its uniqueness rule. → **separate table.**
2. **Repair cost counted twice.** If a maintenance job stores its own amount *and* someone types the same repair into Expenses, the books double-count. → one direction only.
3. **Asset vs Product/Stock.** A bought machine is already a `products` row with `stock`. Capitalise it and both registers claim it.
4. **Location** — reuse `stock_locations`, never a parallel master.

## 4. Proposed DB changes — PROPOSAL ONLY, nothing written

8 new tables, every one `user_id … ON DELETE RESTRICT` + `created_by … SET NULL` (house rule):

| Table | Holds |
|---|---|
| `asset_categories` | name, default method / rate / useful life |
| `assets` | `asset_number` (own AST book), name, category, tag, `vendor_id`, `purchase_id`, `purchase_item_id`, cost, salvage, useful_life_months, method (`slm\|wdv\|none`), rate, in_service_date, `location_id`→stock_locations, `product_id`, `serial_id`→stock_serials, assignee, status, notes |
| `asset_depreciation_entries` | period, opening WDV, charge, closing WDV, `locked` — **computed, stored, never posted to accounting** |
| `asset_maintenance` | MNT-##### job, asset, type (`preventive\|breakdown\|calibration\|inspection`), date, vendor, meter, downtime, **`expense_id`→expenses**, next_due |
| `asset_maintenance_schedules` | interval months / meter, last done, `next_due_date` (stored, so the calendar is one query) |
| `asset_contracts` | warranty **and** AMC in one table — same shape, same reminder |
| `asset_transfers` | from/to location, from/to assignee, date, reason |
| `asset_disposals` | mode, date, proceeds, WDV at disposal, gain/loss, **invoice number recorded, never minted** |

Plus: 1 new `MODULES` entry (`assets`), 2 new `DEFAULT_DOCUMENT_FORMATS` series, and registry entries in `generic.js`.

## 5. Security & data-integrity risks

1. **Tenant key.** `purchases.js`, `warranties.js` and 7 other bespoke routers still read `req.userId` as the tenant key — the known open gap (only `payments.js` is fixed). Any asset router **must** use `req.accountOwnerId || req.userId`, or an employee's assets land under their own id and disappear from the company register.
2. **Three existing tests break on exact counts.** `server/tests/cascade-protection.test.js` asserts **exactly** `49` tenant `user_id` columns (C9) and `deltypeCount('r') === 50` / `=== 0` (C28, C29). Eight new tables make that 58 and 8 → **3 tests fail on a perfectly correct schema.** Must be updated deliberately in the same change; the required-49 list inside `migration_cascade_protection.sql` must stay untouched.
3. **`schema.sql` invariants** — zero `ALTER TABLE`, every FK target declared earlier, and test **A1** now scans every migration column into it. New tables must sit after `vendors`, `purchases`, `stock_locations`, `stock_serials`, `expenses`.
4. **Depreciation must be structurally unable** to touch `purchase_cost`, a purchase row, GST columns, `payments` or invoice totals — your rule 3 enforced by having no write path, not by discipline.
5. **Deletion:** an asset with history must not be deletable. Follow the `stock_locations` pattern — offer deactivate, show delete only where the server truly allows it.
6. **Past periods must lock.** Editing rate or useful life after entries exist would silently rewrite last year's book value.
7. **Reminders are silent until someone opens the page.** No scheduler exists. Flagging it now so the expectation is right.
8. **Cost reality:** every new page = the sidebar in **42 HTML files** + the `server/public` mirror.

## 6. Recommended phases

| Phase | Deliverable |
|---|---|
| **0** | Scope sign-off + 4 answers below |
| **1** | Asset register, **manual only** — schema, API, `assets.html`, module key, AST numbering. No depreciation, no maintenance |
| **2** | Auto-create from purchase — "capitalise this line" on purchase entry, `asset-sync` service modelled on `warranty-sync`, inside the save transaction, idempotent |
| **3** | Depreciation — category defaults, SLM/WDV, per-period entries, book value, period lock. **No accounting posting** |
| **4** | Maintenance — service history, breakdown cost linked to an expense, PM schedules, "Maintenance Due" calendar reusing the cheque-calendar pattern |
| **5** | Warranty + AMC contracts with expiry reminders |
| **6** | Assignment, location, transfers |
| **7** | Disposal + gain/loss |
| **8** | Reports via `/reports/workbook` — register, depreciation schedule, cost per asset, expiry list, downtime |

Each phase ships as migration + `schema.sql` + tests + the same `npm run test:full` gate.

## 7. Four answers needed before Phase 1 — ALL FOUR NOW DECIDED (see section 8)

1. ~~Can an asset also be a stock item, or are assets **always outside stock**?~~ — **DECIDED. See section 8, decision D3.**
2. ~~Is maintenance cost authoritative in `asset_maintenance`, or **always an `expenses` row** linked to it?~~ — **DECIDED. See section 8, decision D1.**
3. ~~Depreciation basis: **Income Tax Act WDV blocks** or **Companies Act SLM per asset**?~~ — **DECIDED. See section 8, decision D2.**
4. ~~"Assigned to": free-text name, the existing employee logins, or a new employee master?~~ — **DECIDED. See section 8, decision D4.**

## 8. Approved scope decisions

### Decision summary

| ID | Decision | Status | Phase |
|---|---|---|---|
| **D1** | Maintenance money lives in `expenses`, linked by `expense_id`. No authoritative amount on `asset_maintenance`, no auto-duplicate expense, read-only display. | **APPROVED** | 4 |
| **D2** | Depreciation is **Income Tax Act WDV blocks**. Rate on the block/category, half-year rule under 180 days, period = financial year, computed and stored, never posted to accounting. | **APPROVED** | 3 |
| **D3** | **An asset CAN also be a stock item.** Capitalise on issue for company use; stock movement history retained. | **APPROVED** | 2 |
| **D4** | Dedicated `employees` master shown as **Staff** (`staff.html`), optional link to `employee_accounts`; `assigned_employee_id` RESTRICT; transfers use `from_employee_id`/`to_employee_id`. | **APPROVED** | 6 |
| **D5** | **Future-phase columns declared up front** in the initial `assets` migration and `schema.sql`; immutable and unused until their phase. | **APPROVED** | 1 |
| **D6** | **`location_id` stays `ON DELETE RESTRICT`**; the existing Stock Locations delete guard is extended to check for linked assets. | **APPROVED** | 1 |
| **D7** | **Two pages:** `assets.html` (register, search, filters, creation) and `asset.html` (details, editing, audit history). | **APPROVED** | 1 |

Recorded as the user approves them. These are binding on every later phase.

### D1 — Maintenance money lives in `expenses` (Question 2, Option B) — APPROVED 10 Dec 2026

- Every maintenance expense is recorded **through the existing `expenses` table**. Nowhere else.
- Each `asset_maintenance` record links to its expense by **`expense_id`**.
- `asset_maintenance` stores **no separate authoritative amount**. There is one money figure for a repair and it is the expense row's.
- **No automatic duplicate expense entries.** The module never writes a second expense for the same repair.
- Maintenance screens show the linked expense amount **read-only**, joined from `expenses`.

**What this changes in the design above:**

- The `asset_maintenance` row in section 4 drops any `cost` column. `expense_id UUID REFERENCES expenses(id)` is the only money link.
- Risk 3.2 ("repair cost counted twice") is closed by schema shape, not by discipline — there is no second place to put the number.
- Reporting "maintenance cost per asset" (phase 8) aggregates `expenses.amount` through the join, so it can never disagree with the Expenses page.
- The payments constraint noted in section 2 (`payments.invoice_type` CHECK) becomes a non-issue for maintenance: a repair is an expense, and expenses already carry their own `payment_method`.
- Open sub-question for phase 4, not yet decided: whether `expense_id` is `NOT NULL` (a maintenance job cannot be logged without its expense) or nullable (a job can be logged first and costed later). Nullable is the safer default for data entry; to be confirmed at phase 4.

### D2 — Depreciation is Income Tax Act WDV blocks (Question 3) — APPROVED 10 Dec 2026

- Depreciation follows the **Income Tax Act**: assets are grouped into **blocks**, and each block's **written-down value** is depreciated at that block's **fixed rate**. No Companies Act SLM, no dual books.
- The rate therefore lives on the **block / category**, not on the asset. `asset_categories` carries `it_block_name` and `depreciation_rate`.
- `assets` needs **no `useful_life_months` and no `salvage_value`** — both were SLM-only. Dropped from the section 4 proposal.
- **Half-year rule applies:** an asset put to use for **under 180 days** in the year of acquisition gets **half** the block rate that year. `in_service_date` is what decides it, so that column stays and matters.
- Depreciation is computed **per financial year**, not per month. `asset_depreciation_entries.period` is a financial year (e.g. `2026-27`), not a month.
- Still binding from the original audit: depreciation is **computed and stored, never posted into accounting** — no write path to `payments`, `expenses`, invoices or `purchases.purchase_cost`. A closed year is **locked** so a later rate change cannot rewrite it.

**Open sub-questions for phase 3, not yet decided:**

- Whether depreciation is held **per asset** (each asset's own WDV, summed to the block) or **per block** (one pooled WDV, as the Act strictly works). Per-asset is recommended: it is the only way "current book value of this machine" can be shown on screen, and it still sums to the correct block figure for the return.
- Which block list to seed (the common ones: Buildings 10%, Plant & Machinery 15%, Furniture 10%, Computers & software 40%, Vehicles 15%).
- Whether a disposal mid-year reduces the block before or after the year's charge.

### D3 — An asset CAN also be a stock item (Question 1, Option B) — APPROVED 10 Dec 2026

- A product held in stock **may be capitalised into the Asset Register** when it is issued for company use.
- The **stock movement history is retained.** Capitalising does not erase or rewrite what the item's purchase and ledger already say.
- `assets.product_id` and `assets.serial_id` therefore stay in the design, and are the link back to stock.

**What this requires, and why — the integrity rules that follow from it:**

1. **Stock must go OUT when an item is capitalised.** Otherwise the same unit is simultaneously sellable stock and a fixed asset, and it is counted twice — once in Stock Summary, once in the Asset Register. The capitalisation writes an **OUT movement**, exactly as a sale or a scrap does, through the existing `applyStockDelta`. No second stock engine.
2. **No new movement type is needed.** `stock_movements.movement_type` already allows **`CONSUMPTION`** (direction OUT, labelled "Consumption" in the ledger UI). Capitalisation can use it with **zero CHECK change and zero migration**. Adding a dedicated `CAPITALISED` type instead would mean a CHECK migration plus edits to `services/stock-ledger.js`, the label map in `pages/stock-ledger-page.js`, and two test files. To be weighed at phase 2 — correctness is identical either way; only the ledger's wording differs.
3. **Serial-tracked units have no honest status for this yet.** `stock_serials.status` allows only `AVAILABLE, SOLD, RETURNED, RETURNED_TO_SUPPLIER, DAMAGED, SCRAPPED`. A capitalised unit is none of those. Either a new status (`IN_USE` / `CAPITALISED`) is added — a CHECK migration touching 3 test files and 4 source files — or the serial is left `AVAILABLE` and lies about being sellable. **Recommendation: add the status.** This is the one genuine schema cost D3 creates.
4. **Cost basis is read, never retyped.** `assets.purchase_cost` comes from the purchase line (or the stock valuation at issue), so the asset's opening WDV cannot disagree with what was actually paid.
5. **Capitalisation must be idempotent.** Issuing the same unit twice must not mint two assets, and re-saving must not move stock twice — the same reconcile-don't-insert discipline `warranty-sync.js` already uses.
6. **Selling a capitalised asset later is a disposal, not a stock sale.** The unit left stock when it was capitalised, so it cannot be invoiced off the shelf. Per the original audit, a disposal **records** the invoice number and never mints one.
7. **GST flag for your CA, not a decision I should make:** goods bought as inputs with ITC claimed and later capitalised as capital goods may need different ITC treatment. Phase 2 should capture whether ITC was claimed as input or capital, and leave the tax judgement to your accountant.

### D4 — A dedicated employee master, shown as "Staff" (Question 4, Option C) — APPROVED 10 Dec 2026

- Create a **dedicated `employees` master**, presented in the UI as **Staff (`staff.html`)** — deliberately NOT named "Employees", because the existing `employees.html` and `/employees` API are **login management** and a second "Employees" page would read as a duplicate feature.
- **Optional link to `employee_accounts`** where that person also has an app login. Optional is the point: a technician or driver with no login must still be able to hold an asset.
- Assets carry **`assigned_employee_id`** referencing the new master, **`ON DELETE RESTRICT`** — someone who still holds equipment cannot be deleted.
- Asset transfers carry **`from_employee_id`** and **`to_employee_id`**, so custody history groups reliably per person instead of by spelling.
- **Implemented in Phase 6, not Phase 1.** Phase 1 declares the column and leaves it empty.

### D5 — Future-phase columns are declared up front (Phase 1 schema) — APPROVED 10 Dec 2026

- The **Phase 2, 3 and 6 columns are declared in the initial `assets` migration and in `schema.sql`**, not added later.
- Covered: `purchase_id`, `purchase_item_id`, `product_id`, `serial_id` (Phase 2, per D3), `assigned_employee_id` (Phase 6, per D4), and `asset_categories.depreciation_rate` / `it_block_name` (Phase 3, per D2).
- They are **immutable and unused until their phase.** Phase 1 writes none of them, reads none of them, and shows none of them. Each sits in the router's `immutable` list so a PATCH cannot reach it.

**Why, and what it buys:**

- Phases 2, 3 and 6 become **pure logic changes** instead of migrations against a table that by then holds live asset data. Fewer migrations on populated tables is fewer chances to lose or mangle a row.
- It matches how this schema already works — `eway_bills` declares its `ewb_*` columns ahead of any NIC integration, for the same reason.
- `assigned_employee_id` carries **no foreign key in Phase 1**, because `employees` does not exist yet. Phase 6 adds the FK. That is safe precisely because nothing writes the column, so every value is NULL when the constraint arrives.
- Test **A1** (every column a migration adds is declared in `schema.sql`) is satisfied by construction.

### D6 — Stock Location protection stays strict (Phase 1) — APPROVED 10 Dec 2026

- `assets.location_id` keeps **`ON DELETE RESTRICT`**. A location holding assets cannot be deleted.
- The **existing Stock Locations delete guard is extended to count linked assets** before offering or allowing a delete.

**Why both halves are needed:**

- RESTRICT alone is correct but not honest. The Stock Locations page computes "can I delete this?" from **stock only** (`quantity_held === 0 && !is_default`), so without the guard change it would offer a Delete button that the database then refuses with an opaque error — the exact failure-after-the-click the page was written to avoid.
- The alternative, `ON DELETE SET NULL`, was rejected: it would silently forget where an asset is the moment a location is removed.
- This is a deliberate, small edit to an **existing** module (`server/src/routes/stock.js` and the Stock Locations page), and it is the only place Phase 1 touches code outside the asset module.

### D7 — Two pages, list and detail (Phase 1 UI) — APPROVED 10 Dec 2026

- **`assets.html`** — the Asset Register: list, search, filters, and asset creation. This is the page in the sidebar.
- **`asset.html`** — one asset: full details, editing, and audit history.
- Mirrors the existing `purchase-orders.html` / `purchase-order.html` pair, so the pattern is already proven in this codebase.
- Both pages are listed in the `assets` module's `pages` array and therefore both are permission-gated; only `assets.html` gets a sidebar link, exactly as `purchase-order.html` is gated without being linked.
- Review note, not a blocker: `assets.html` and `asset.html` differ by one character. Worth a second look during the 84-file sidebar edit.

---

Nothing is implemented and nothing will be until implementation is explicitly approved.
