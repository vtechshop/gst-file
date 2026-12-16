# Asset Module — Phase 2 Plan
## Purchase Auto-Capitalisation & Stock-to-Asset Conversion

Read-only architecture review, 11 December 2026. No code was changed to produce this.
Phase 1 is committed as `4270af7` (111 files, gate 2261/0/0). Decisions D1–D7 in
`ASSET-MODULE-AUDIT.md` are binding; this plan implements **D3** and the Phase 2 half of **D5**.

**Phase 2 does NOT include:** depreciation (Phase 3), maintenance (Phase 4), warranty/AMC
(Phase 5), staff assignment (Phase 6), disposal (Phase 7). No expense record is created. No ITC
is reversed, adjusted or recalculated.

---

## 1. Existing code paths and tables — verified, not assumed

### Tables Phase 2 touches

| Table | Relevant shape | Phase 2 |
|---|---|---|
| `assets` | already carries `purchase_id`, `purchase_item_id`, `product_id`, `serial_id` — **all `ON DELETE SET NULL`** (confirmed `confdeltype = 'n'` in `pg_constraint`) | columns added |
| `stock_serials` | `status` CHECK allows `AVAILABLE, SOLD, RETURNED, RETURNED_TO_SUPPLIER, DAMAGED, SCRAPPED`; constraint is named **`stock_serials_status_check`**; unique on `(user_id, serial_no)` via `uq_stock_serials_user_serial` | CHECK widened |
| `stock_movements` | `movement_type` CHECK already allows **`CONSUMPTION`**; carries `serial_id`, `source_type`, `source_id`, `source_item_id`, `location_id`, `rate`, `balance_after` | **no change** |
| `stock_balances` | `CHECK (quantity >= 0)` — the database itself refuses an overdraw | **no change** |
| `products` | `stock DECIMAL(15,3)` (NULL = not stock-tracked), `serial_tracking BOOLEAN`, `unit`, `default_rate` (a **selling** rate) | **no change** |
| `purchases` | `taxable_amount`, `gst_amount`, `igst/cgst/sgst`, `supply_type`, `transport_charge*` | **no change** |
| `purchase_items` | `quantity`, `rate`, `discount_percentage`, `gst_percentage`, `taxable_value`, `gst_amount`, `igst/cgst/sgst`, `cess_amount`, `gst_treatment`, `sort_order` | **no change** |

### Code paths to reuse

- **`applyStockDelta(client, userId, productId, deltaQty, movement)`** — `server/src/services/stock-ledger.js:146`.
  Locks `products` then `stock_balances` (in that order, by location id), refuses a negative
  balance at the location *and* company-wide, updates both accounts, and writes the
  `stock_movements` row. **Every** stock change in the app goes through it. Phase 2 adds no
  second stock engine.
- **`movePerUnit(client, userId, rows, sign, movement)`** — `server/src/routes/purchases.js:209`.
  One movement of 1 per serialised unit, each carrying its own `serial_id`. Phase 2 copies this
  shape for serial capitalisation.
- **`transitionSerial(client, userId, serialId, nextStatus)`** — `server/src/services/stock-serials.js:276`.
  The single gate for serial state changes, driven by the `SERIAL_TRANSITIONS` table.
- **`reserveDocumentNumberOn(client, userId, 'asset')`** and **`writeAudit(client, …)`** —
  `server/src/routes/documents.js`. Already wired for the `asset` book (`AST-#####`).
- **Phase 1's own router** — `server/src/routes/assets.js`: `ownerIdOf()`, `scopeClause()`,
  `resolveFields()`, `storedShape()`, the `NOT_YET` gate at lines 295–301 that currently refuses
  `purchase_id`, `purchase_item_id`, `product_id` and `serial_id` with "written by Phase 2".

### Protections Phase 2 inherits for free (verified in code)

1. **A capitalised unit cannot be sold.** `sellSerials` refuses any status other than
   `SELLABLE_STATUS = 'AVAILABLE'` (`stock-serials.js:205+`). `IN_USE` is therefore unsellable the
   moment the status exists — D3 rule 6 needs no new code.
2. **A capitalised unit blocks deleting its purchase.** `releaseReceivedSerials`
   (`stock-serials.js:183`) throws `serial_in_use` (409) for any serial that is not `AVAILABLE`,
   and the purchase delete path calls it (`purchases.js:638`). Deleting a bill whose unit was
   capitalised is already refused, with a readable message.
3. **Stock cannot go negative.** `applyStockDelta`'s check plus the `stock_balances` CHECK.
4. **Serial reconciliation stays balanced.** `reconcileSerials` counts only
   `('AVAILABLE','RETURNED','DAMAGED')` as on-the-shelf (`stock-serials.js:438+`). `IN_USE` must
   **not** be added to that list: the unit left stock, the CONSUMPTION movement decremented the
   balance, and the two accounts stay matched precisely because `IN_USE` is excluded.
5. **The ledger already reads correctly.** `client/js/pages/stock-ledger-page.js:16` labels
   `CONSUMPTION` as "Consumption". No label work for the movement itself.

---

## 2. Four findings that shape the design

These are the reasons the plan is shaped the way it is. Each was verified in the repository.

### F1 — `purchase_items.id` is NOT stable across a purchase edit (**the critical one**)

`purchases.js:480` deletes every line of the purchase and re-inserts them on each save:

```js
await client.query(`DELETE FROM ${itemsTable} WHERE ${itemFk} = $1 AND user_id = $2`, …);
```

`assets.purchase_item_id` is `ON DELETE SET NULL`. So **re-saving a purchase silently nulls the
asset's link to its line** — no error, no warning. `purchase_item_id` therefore cannot be the
identity that answers "has this line already been capitalised?".

`warranty-sync.js` already solved this exact problem for invoices: it identifies a line by
*product + position among lines of that product*, stores `invoice_item_id` as a refreshable
convenience, and re-points it inside the invoice's own transaction. Phase 2 needs an equivalent,
**Decision 1A is APPROVED (11 December 2026):** the asset stores a stable
`purchase_line_key`, and `purchases.js` gains a small sync that re-points `purchase_item_id`
after its lines are re-inserted — inside the purchase's own transaction, exactly as
`warranty-sync.js` does for invoices. A purchase stays fully editable and the asset keeps its
link to the line it was capitalised from.

### F2 — There is no stock valuation engine

`grep` for moving average / valuation / cost price over `server/src` returns nothing.
`products.default_rate` is a selling rate used by invoices. The only record of what a unit cost
is the purchase line that brought it in, and `stock_movements.rate` on its `PURCHASE` row.

- A **serial-tracked** unit can be traced exactly: `stock_serials.source_type = 'purchase'` and
  `source_id = <purchase id>` are set by `receiveSerials` (`stock-serials.js:138`, called from
  `purchases.js:167`). Its purchase line is then `purchase_items` matched on
  `(purchase_id, product_id)`.
- A **counted** unit cannot be traced at all — one of five identical bolts has no identity.

**Decision 2A is APPROVED (11 December 2026):** capitalising counted stock **requires** the
purchase line the units came from. Cost and tax are read from that line, never retyped and never
guessed from a stale rate. No valuation engine is built in this phase.

### F3 — Serials carry no `purchase_item_id`

`stock_serials` has `purchase_order_item_id` but no `purchase_item_id`. Tracing a serial to its
purchase **line** means matching `(purchase_id, product_id)`, which is ambiguous when the same
product appears on two lines of one bill — a real case (`tests/purchase-bill-multi.test.js`).
The plan handles it by recording what it can prove and leaving `purchase_item_id` NULL when the
match is ambiguous, rather than guessing.

### F4 — Two existing gaps Phase 2 must work around, not fix

- **`purchases.js` files every row under `req.userId`, not the company.** An employee's purchase
  is stored under the employee's own id (one of the nine bespoke routers in the known owner-id
  gap; only `payments.js` is fixed). A Phase 2 endpoint scoped on `ownerIdOf(req)` will therefore
  **not find a purchase an employee created**. For a single-Admin tenant — the current reality —
  the two ids are identical and nothing is affected. Phase 2 states this limit in the refusal
  message rather than silently returning "not found".
- **`applyStockDelta` writes `created_by = $1`**, the same argument as `user_id`
  (`stock-ledger.js:207`). Passing the company id as the tenant makes the movement's author the
  company, not the person. Phase 2 passes the company (correct tenancy) and records the person on
  the **asset** instead, where Phase 1 already keeps `created_by`. Widening
  `applyStockDelta`'s signature is out of scope.

---

## 3. Proposed schema changes

One migration, `migration_asset_capitalisation.sql`, purely additive apart from one widened CHECK.

### 3a. `stock_serials.status` gains `IN_USE`

```sql
ALTER TABLE stock_serials DROP CONSTRAINT IF EXISTS stock_serials_status_check;
ALTER TABLE stock_serials ADD CONSTRAINT stock_serials_status_check
  CHECK (status IN ('AVAILABLE','SOLD','RETURNED','RETURNED_TO_SUPPLIER',
                    'DAMAGED','SCRAPPED','IN_USE'));
```

Widening a CHECK can never invalidate an existing row. `schema.sql` gets `IN_USE` **inline** in
the table's own CHECK (schema.sql must contain zero `ALTER TABLE` at line start — test A5).

Source changes that follow: `SERIAL_STATUSES` and `SERIAL_TRANSITIONS` in
`services/stock-serials.js` (`AVAILABLE → IN_USE`, and `IN_USE → AVAILABLE` only by reversing the
capitalisation, never from the status screen — the same rule `SOLD` already has), and the three
client maps in `client/js/pages/stock-serials.js` (lines 14, 26, 179).

### 3b. `assets` gains capitalisation and tax columns

```sql
ALTER TABLE assets
  ADD COLUMN IF NOT EXISTS capitalised_from   TEXT,          -- 'purchase' | 'stock' | NULL
  ADD COLUMN IF NOT EXISTS capitalised_at     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS capitalised_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS purchase_line_key  TEXT,          -- stable identity, see Decision 1
  ADD COLUMN IF NOT EXISTS stock_movement_id  UUID REFERENCES stock_movements(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS purchase_taxable_value DECIMAL(15,2),
  ADD COLUMN IF NOT EXISTS purchase_gst_percentage DECIMAL(5,2),
  ADD COLUMN IF NOT EXISTS purchase_gst_amount    DECIMAL(15,2),
  ADD COLUMN IF NOT EXISTS itc_treatment      TEXT,          -- see section 7
  ADD COLUMN IF NOT EXISTS itc_claimed_period TEXT,          -- 'YYYY-MM', the period of the original claim
  ADD COLUMN IF NOT EXISTS intended_use       TEXT,          -- what Rules 42/43 actually turn on
  ADD COLUMN IF NOT EXISTS itc_note           TEXT;

ALTER TABLE assets
  ADD CONSTRAINT assets_capitalised_from_values
    CHECK (capitalised_from IS NULL OR capitalised_from IN ('purchase','stock')),
  ADD CONSTRAINT assets_itc_treatment_values
    CHECK (itc_treatment IS NULL OR itc_treatment IN
      ('claimed_as_input','claimed_as_capital_goods','not_claimed_gst_in_cost',
       'blocked_17_5','for_review')),
  ADD CONSTRAINT assets_intended_use_values
    CHECK (intended_use IS NULL OR intended_use IN
      ('wholly_taxable','mixed','exempt','non_business')),
  ADD CONSTRAINT assets_itc_period_shape
    CHECK (itc_claimed_period IS NULL OR itc_claimed_period ~ '^[0-9]{4}-[0-9]{2}$'),
  ADD CONSTRAINT assets_purchase_tax_nonneg
    CHECK ((purchase_taxable_value IS NULL OR purchase_taxable_value >= 0)
       AND (purchase_gst_amount    IS NULL OR purchase_gst_amount    >= 0));
```

Why three money columns and not one: under the Income Tax Act the cost that enters the WDV block
depends on whether the GST was claimed as ITC. If it was, the block takes the **taxable value**;
if it was not, the GST **forms part of the cost**. Phase 3 cannot compute an honest opening WDV
from a single number, so Phase 2 records both halves and the treatment, and `purchase_cost`
(Phase 1's existing column) holds the capitalised figure that follows from them.

### 3c. Two unique indexes — the duplicate guards

```sql
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_serial
  ON assets (user_id, serial_id) WHERE serial_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_assets_purchase_line
  ON assets (user_id, purchase_line_key) WHERE purchase_line_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_assets_capitalised
  ON assets (user_id, capitalised_from, capitalised_at);
```

### 3d. Rollback — `migration_asset_capitalisation_rollback.sql`

1. `DROP INDEX` the three indexes; `DROP CONSTRAINT` the three CHECKs; `DROP COLUMN` the ten columns.
2. **Refuse rather than destroy** if any serial is `IN_USE`, the same way
   `migration_purchase_order_payments_rollback.sql` refuses to destroy an advance:
   narrowing the CHECK back would otherwise make existing rows un-updatable, or require silently
   rewriting a unit's state. The message names the count and tells the operator to reverse those
   capitalisations first.
3. Then narrow `stock_serials_status_check` back to the six values.

### What does **not** change
`stock_movements`, `stock_balances`, `products`, `purchases`, `purchase_items` — no column, no
constraint, no data. The original purchase and the full movement history are preserved exactly,
as required. No new table, so `cascade-protection.test.js` C9/C28/C29 should be unaffected
(`capitalised_by` is not an ownership key); this is asserted, not assumed, in the test plan.

---

## 4. Purchase → Asset workflow

**`POST /api/assets/capitalise/purchase-line`** (in `routes/assets.js`, mounted before the
generic router as Phase 1 already is).

Request: `purchase_id`, `product_id`, `line_index` (position among lines of that product),
`units` (default: the whole line quantity), `serial_ids[]` (required when the product is
serial-tracked), `category_id`, `location_id`, `name`, `in_service_date`, `itc_treatment`, `notes`.

One transaction on one client:

1. `BEGIN`.
2. `SELECT … FROM purchases WHERE id = $1 AND user_id = $2 FOR UPDATE` — company-scoped. Not
   found → 404 naming the F4 limit when the caller is an employee.
3. Read the matching `purchase_items` row(s); compute the per-unit `taxable_value`,
   `gst_amount` and `gst_percentage` from the line (never retyped — D3 rule 4).
4. **Idempotency check** — `purchase_line_key` already present → `409` naming the asset number
   that already holds it.
5. Decide whether stock moves:
   - line has **no `product_id`** (a machine typed as free text) → nothing to move;
   - product is **not stock-tracked** (`products.stock IS NULL`) → nothing to move;
   - product **is** stock-tracked → stock must go OUT (D3 rule 1).
6. `reserveDocumentNumberOn(client, ownerId, 'asset')` — in this transaction, so a failure leaves
   no hole in the AST book.
7. `INSERT` the asset(s): one asset per unit for serial-tracked goods, one asset per
   capitalisation for counted goods.
8. If stock moves: `applyStockDelta(client, ownerId, productId, -units, { type: 'CONSUMPTION',
   sourceType: 'asset', sourceId: <asset id>, reason: 'Capitalised into the Asset Register',
   rate: <per-unit cost>, locationId })` — one movement per serial for tracked goods. Store the
   returned movement id on `assets.stock_movement_id`.
9. Serial-tracked: `transitionSerial(… 'IN_USE')` for each unit.
10. `writeAudit(client, ownerId, 'asset', 'assets', id, number, 'created', { capitalised_from:
    'purchase', purchase_number, units, … })`.
11. `COMMIT`. Any failure → `ROLLBACK`: no asset, no movement, no number consumed, no serial moved.

A companion **`GET /api/assets/capitalise/purchase/:id`** returns the bill's lines annotated with
`already_capitalised` and `units_available`, so the form can show what is left rather than
discovering it on submit.

---

## 5. Stock → Asset workflow

**`POST /api/assets/capitalise/stock`** — "issue for company use".

Request: `product_id`, `location_id`, `units` **or** `serial_ids[]`, `category_id`, `name`,
`in_service_date`, **`purchase_id` and `line_index`** (required — Decision 2A: the line the units
came from), `itc_treatment`, `intended_use`, `notes`.

Identical transaction shape to section 4, minus the purchase lock, plus:

- **Serial-tracked** products: `serial_ids` are mandatory. Each serial is locked
  (`lockSerials`), must be `AVAILABLE`, becomes `IN_USE`, and gets its own CONSUMPTION movement of
  1 and its own asset. The existing `/stock/adjustment` endpoint already refuses serialised
  products for exactly this reason (`stock.js:884`) — Phase 2 follows the same rule rather than
  weakening it.
- **Counted** products: `units` must be ≤ the balance at that location; `applyStockDelta` and the
  `stock_balances` CHECK enforce it. Where the cost came from is Decision 2.
- `capitalised_from = 'stock'`, `product_id` and (for tracked goods) `serial_id` recorded, so the
  asset points back at the stock history that is left untouched behind it.

---

## 6. Duplicate prevention and transaction strategy

| Source | Guard | Where it lives |
|---|---|---|
| A serial-tracked unit | `uq_assets_serial` unique index **and** the `AVAILABLE → IN_USE` one-way transition: a second attempt finds the unit `IN_USE` and `transitionSerial` refuses it | database + `SERIAL_TRANSITIONS` |
| A purchase line | `uq_assets_purchase_line` on `purchase_line_key`, checked in the transaction and backed by the index so a race loses on commit | database + endpoint |
| Counted stock, no purchase link | **No natural key, by design** — issuing 2 bolts today and 3 tomorrow is legitimate. The only limit is the balance, enforced by `applyStockDelta` and the `quantity >= 0` CHECK | stock ledger |

**Transaction rules, all already house style:**
one `pool.connect()` client per request; `BEGIN` … `COMMIT` with `ROLLBACK` in `catch` and
`release()` in `finally`; locks taken in the order `applyStockDelta` requires (purchase header →
product → balances by location id) so Phase 2 cannot deadlock against a concurrent purchase save;
the AST number and the audit row drawn on the **same client** so both roll back together.

**Reversal.** `DELETE /api/assets/:id` exists from Phase 1 and currently just deletes. For a
capitalised asset that is wrong: the stock went out and must come back. Phase 2 extends the
delete path so that an asset with `capitalised_from = 'stock'` or `'purchase'` and a
`stock_movement_id` writes the reversing `ADJUSTMENT_IN` movement, returns an `IN_USE` serial to
`AVAILABLE`, and only then deletes — one transaction, audited as `deleted`. Without this, an
un-doable mistake would strand stock.

---

## 7. ITC treatment — captured for CA review, never decided automatically

**What the app does today** (verified): `client/js/gst/gstr3b.js:172-176` sums the `igst`,
`cgst` and `sgst` of **every** purchase in the period into GSTR-3B Table 4(A)(5), *"All other
ITC"*. There is no capital-goods split, no Rule 42/43 apportionment, and no reversal mechanism
anywhere in the codebase.

**What Phase 2 does:** records the facts and flags the question. It does not touch GSTR-3B, does
not reverse credit, and does not change a single rupee of any return.

`assets.itc_treatment` is one of four values, and the capitalisation form asks for it:

| Value | Means |
|---|---|
| `claimed_as_input` | claimed as input credit when bought; the goods are now capital goods (§2(19)) — the Rule 43 review case if there is any exempt or non-business use |
| `claimed_as_capital_goods` | claimed knowing it was a capital purchase |
| `not_claimed_gst_in_cost` | no credit taken; the GST forms part of the asset's cost and is depreciated (the §16(3) choice made the other way) |
| `blocked_17_5` | ineligible under §17(5) — a ≤13-seat motor vehicle, goods into immovable property; reversal territory, with interest under §50 |
| `for_review` | **the default** — flagged, nothing assumed |

`intended_use` is recorded alongside it (`wholly_taxable` / `mixed` / `exempt` / `non_business`),
because that — not the accounting classification — is what Rules 42 and 43 turn on. And
`itc_claimed_period` records the tax period of the original claim, which GSTR-9 Table 6 needs and
which the Phase 7 disposal computation cannot be done without.

### What the GST review established (11 December 2026)

A review of the position, against the CGST Act, Rule 43 and the current return instructions:

- **No reversal is triggered by capitalisation itself.** Eligibility under §16(1) is tested on use
  in the course or furtherance of business, and own business use satisfies it. §17(5)(h) covers
  goods lost, stolen, destroyed, written off or given away — own use is none of these. Schedule I
  para 1 needs a transfer to another person; an internal reclassification is not one.
- **Capitalising is what makes them capital goods.** §2(19) defines capital goods by a single
  test — value capitalised in the books. The classification changes on the capitalisation date
  even though the eligibility usually does not.
- **§16(3) is the rule that actually bites:** no ITC on the tax component if depreciation is
  claimed on that component under the Income Tax Act. One or the other, never both — which is
  precisely why section 3b stores the taxable value and the GST as separate numbers.
- **Rules 42/43 bite only with exempt or non-business use.** Rule 42 apportions input credit in
  the month; Rule 43 spreads capital-goods credit over 60 months. A reclassification mid-stream
  may need recomputing on the Rule 43 basis.
- **GSTR-3B does not change at capitalisation.** Both input and capital-goods ITC are reported in
  Table 4(A)(5), so the app's existing behaviour is already correct. Reversals, if any, belong in
  4(B)(1).
- **GSTR-9 Table 6 requires the bifurcation** of ITC availed into inputs, capital goods and input
  services — the concrete reason to keep the record even when nothing is reversed.
- **Rule 56** requires the stock register to show goods removed from stock; the CONSUMPTION
  movement satisfies it.
- **§18(6) with Rules 40(2)/44 applies at disposal (Phase 7), not here:** the higher of the ITC
  reduced by 5% per quarter from the invoice date, or tax on the transaction value. Recording the
  invoice date and the ITC amount now is what makes that computable then.

Still to confirm with the CA before the migration is written, because the CHECK pins the list:
the five values above, and the answers to three questions about the business's own facts — whether
it makes any exempt or nil-rated supplies, whether any capitalised asset will have
personal/non-business use, and whether any of them fall under §17(5).

**The question for the CA, stated plainly:** goods bought as trading inputs with ITC claimed in
full, later taken out of stock and used by the business as a fixed asset, may require a different
ITC treatment from the one already filed — potentially an apportionment or a reversal under
Rules 42/43, and a different treatment again if the asset is used for exempt or non-business
purposes. Phase 2 therefore ships a **"Capitalised goods — ITC review"** report listing, per
asset: the purchase number and date, the taxable value, the GST claimed (split IGST/CGST/SGST),
the period in which it was claimed, the capitalisation date, and the current flag. Whatever the
CA decides becomes a Phase 3+ rule, approved separately. `itc_note` holds their answer.

---

## 8. Permissions and tenant isolation

- **Permission: `assets:create`.** Capitalising creates an asset and moves stock as a
  consequence — exactly as raising an invoice moves stock under the `invoices` module without
  needing `stock:edit`. Following that precedent keeps one rule per action instead of a compound
  one. Reversal (the extended delete) requires `assets:delete`.
- **No new module, no new action verb.** `shared/access-modules.js` and its byte-identical
  `server/shared/` copy are unchanged, so the `?v=5` cache key stays and no page needs re-serving
  for permissions.
- **Tenancy:** every statement scoped on `ownerIdOf(req)` — the company. A `purchase_id`,
  `product_id`, `serial_id`, `location_id` or `category_id` from another company is refused by a
  scoped lookup, never by a foreign key alone (a foreign key only proves the row exists — the
  lesson Phase 1's AS19 pins).
- **Record scope:** an employee at `record_scope: 'own'` sees and reverses only assets they
  raised, through Phase 1's existing `scopeClause(req, params, table)`.
- **The F4 limit is surfaced, not hidden:** when a purchase is not found under the company id and
  the caller is an employee, the message says the purchase may have been filed under the person
  who entered it, rather than implying the bill does not exist.

---

## 9. UI changes

**Primary entry point — the Asset Register** (keeps the purchase and stock pages almost untouched):

- `assets.html` + mirror: the **New Asset** button becomes a small menu — *Blank*,
  *From a purchase*, *From stock*. Two new modals; `assets.js?v=2 → ?v=3`.
- `asset.html` + mirror: a **Source** card showing where the asset came from — purchase number
  and date (linked), or product and serial — plus the taxable value, GST and the ITC flag, and a
  *Reverse capitalisation* action for whoever has `assets:delete`. `asset-detail.js?v=2 → ?v=3`.

**Secondary entries:**

- `stock-serials.html` + mirror: an `IN_USE` badge ("In use — capitalised"), the unit's asset
  number linked in its row, and an *Issue for company use* action on an `AVAILABLE` unit.
  `stock-serials.js` cache key bumped.
- `stock.html` + mirror: *Issue for company use* on a counted stock row.
- `purchase-list.html` + mirror: one row action, *Capitalise*, shown when the bill still has an
  uncapitalised line. **Decision 3 APPROVED — in scope for this phase.**
- `reports.html` + mirror: the ITC review report.

No page loses a feature; every changed asset gets a new `?v=` and every root file is re-mirrored
into `server/public` by direct copy (never `npm run build:public` while files are unstaged — it
deletes `server/public` and rebuilds from `git ls-files`).

---

## 10. Test plan

### New suite — `server/tests/asset-capitalisation.test.js` (API, against `gst_stock_scratch`)

Numbering, atomicity, idempotency:
1. Capitalising a purchase line mints one asset with an AST number, one CONSUMPTION movement, and one audit entry.
2. A refused capitalisation consumes no AST number and leaves no movement, no serial change and no audit row.
3. The same purchase line twice → 409 naming the existing asset; still exactly one asset, one movement.
4. The same serial twice → 409; the unit stays `IN_USE` with one asset.
5. Capitalising more units than the line holds → refused, nothing written.
6. Capitalising more counted stock than the location holds → refused by the balance guard.
7. A line with no `product_id` capitalises with no stock movement at all.
8. A non-stock-tracked product capitalises with no movement.

History preserved:
9. The purchase, its lines and its original PURCHASE movement are byte-for-byte unchanged after capitalisation.
10. The CONSUMPTION movement carries `source_type='asset'`, the asset's id, the serial id where applicable, and a correct `balance_after`.
11. `products.stock` and the location balance each fall by exactly the units capitalised.

Serials:
12. `AVAILABLE → IN_USE` only; `SOLD`, `DAMAGED`, `RETURNED_TO_SUPPLIER`, `SCRAPPED` are refused with their reason.
13. An `IN_USE` unit cannot be invoiced (`sellSerials` refuses it).
14. An `IN_USE` unit cannot be set back to `AVAILABLE` from the status screen — only by reversing the capitalisation.
15. `reconcileSerials` reports **balanced** after capitalisation (the regression that would prove `IN_USE` was wrongly counted as on-shelf).
16. A serial-tracked product refuses capitalisation without `serial_ids`.

Purchase interactions:
17. Deleting a purchase whose unit is `IN_USE` is refused with `serial_in_use`; the purchase, the asset and the stock are untouched.
18. **The F1 regression, under 1A:** re-saving a purchase that has a capitalised line leaves
    `assets.purchase_item_id` pointing at the *new* line row (not NULL), `purchase_line_key`
    unchanged, and the asset still blocked from a second capitalisation.
19. Editing that purchase's OTHER lines, adding a line, and reordering lines each leave the
    capitalised asset's link intact.
20. Deleting a purchase whose **counted** line was capitalised: `purchase_id` and
    `purchase_item_id` go NULL by the existing FKs, `purchase_line_key` survives, the asset keeps
    its recorded cost and tax, and the audit trail still names the bill it came from.

Reversal:
21. Reversing a capitalised asset returns the stock, returns the serial to `AVAILABLE`, writes the reversing movement, audits `deleted`, and is itself atomic.
22. Reversing twice is refused.

Tenancy and permissions:
23. A purchase, product, serial, location or category belonging to another company is refused though the rows exist.
24. Another company's capitalised asset cannot be read, reversed or re-capitalised.
25. `assets:create` is required; `view` alone is refused; no grant is 403.
26. An employee's capitalisation lands under the company with `created_by` the employee; `record_scope: 'own'` narrows what they can reverse.
27. The ITC flag defaults to `for_review`, `intended_use` and `itc_claimed_period` are validated against their CHECKs, and no GSTR-3B figure changes.
28. The re-point sync in `purchases.js` is company-scoped: a purchase save cannot re-point another tenant's asset.

### New static suite — `asset-capitalisation-page.test.js`
Schema/migration shape (additive, `IN_USE` in both files, the rollback's refusal before any
destructive statement, indexes partial, FK delete actions); `IN_USE` present in `SERIAL_STATUSES`,
in the transition table, and in all three client maps; **`IN_USE` absent from `reconcileSerials`'s
held list**; root/mirror byte-identity; cache keys bumped; no write to purchases, purchase_items,
expenses, invoices or payments anywhere in the new code.

### Regression suites that must stay green (run explicitly, then the full gate)
`stock-serials.test.js`, `stock-serials-guards.test.js`, `stock-serials-returns.test.js`,
`stock-ledger*.test.js`, `purchases*.test.js`, `purchase-bill-multi.test.js`,
`purchase-orders*.test.js`, `invoice*.test.js` (selling a serial), `warranty*.test.js`
(shares `stock_serials`), `asset-register*.test.js`, `cascade-protection.test.js` (assert C9/C28/C29
totals are **unchanged** — no new ownership key), then `npm run test:full` with
`STOCK_TEST_DATABASE_URL` on `gst_stock_scratch`.

### Browser testing
Playwright is **not installed in this checkout**, so the browser plan is a written click-through
to be executed manually and reported, with optional Playwright specs if it is installed first:
capitalise a serial-tracked purchase line and check the register, the ledger, the serial badge and
the asset's Source card; capitalise counted stock and check the balance fell; try both duplicates
and read the refusals; reverse one and confirm stock and serial return; delete the purchase and
read the refusal; sign in as an employee with only `assets:view` and confirm the actions are
absent; then with `assets:create` and confirm they work.

---

## 11. Risks and unresolved decisions

### Decisions — approved 11 December 2026

| | Decision | Approved | What it means for the build |
|---|---|---|---|
| **1** | How a capitalised purchase line is identified (F1) | **1A** | `assets.purchase_line_key` is the stable identity, and `purchases.js` gains a company-scoped sync that re-points `purchase_item_id` after its lines are re-inserted, inside the purchase's own transaction. A bill stays fully editable. ~40 lines in the most heavily tested save path in the app, so the regression list in section 10 runs before and after. |
| **2** | Cost basis for counted stock (F2) | **2A** | Capitalising counted stock **requires** the purchase line the units came from. Cost and tax are read from it. No valuation engine, no stale-rate guessing. The person has to know which bill — acceptable for an asset. |
| **3** | The purchase-list shortcut | **Approved** | The one-click *Capitalise* row action on `purchase-list.html` is in scope: two more files, two more mirrors, one cache key. |

### Still open — one question, for the CA not for the build

**Decision 4 — the ITC vocabulary.** Section 7 now carries the five values that follow from the
GST review, plus `intended_use` and `itc_claimed_period`. The CHECK constraint pins that list, so
the CA's confirmation is wanted **before the migration file is written** — along with their
answers on whether the business makes exempt or nil-rated supplies, whether any capitalised asset
will have non-business use, and whether any fall under §17(5).

This does not block starting the build: sections 3a (the `IN_USE` status), 4, 5, 6 and the whole
of the stock side are independent of it. If you want to begin before the CA replies, the honest
order is to implement everything except the `itc_treatment` CHECK, and add that constraint in the
same migration once the list is settled.

### Risks carried, with their mitigation

| Risk | Mitigation |
|---|---|
| Widening a CHECK is easy; **narrowing it back is not** — the rollback cannot undo `IN_USE` rows | The rollback refuses while any unit is `IN_USE` and says how many, as the purchase-order-payments rollback already refuses to destroy an advance |
| `IN_USE` added to `reconcileSerials`'s held list by a later mistake would silently double-count every capitalised unit | A static test asserts its absence, with the reason written next to it |
| Touching `purchases.js` (Decision 1A) could disturb the purchase save | The full regression list in section 10 runs before and after; `npm run test:full` is the gate |
| The F4 owner-id gap makes employee-created purchases uncapitalisable | Documented, surfaced in the refusal message, and unchanged by this phase — fixing the nine routers is its own piece of work |
| A capitalised asset is deleted and the stock never comes back | The extended delete path (section 6) is part of this phase, not deferred |
| Two people capitalising the same unit at once | The unique indexes decide it at commit; the loser gets the 409, not a second asset |

### Not in this phase, deliberately
Depreciation on the capitalised cost (Phase 3 — which is why the tax columns are recorded now);
a `CAPITALISED` movement type (D3 rule 2 — `CONSUMPTION` is correct and free); any GSTR-3B or ITC
figure change; the `assets_held` figure on reports; bulk capitalisation of a whole bill in one
click (one line at a time first, until the single-line path is proven).
