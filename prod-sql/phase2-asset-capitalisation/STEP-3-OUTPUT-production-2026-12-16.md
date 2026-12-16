# STEP 3 output — production, 16 December 2026

Phase 2, Asset capitalisation. Captured from the Neon SQL Editor **after**
STEP 2 committed. **All 13 checks as expected. Zero data drift.**

| | |
|---|---|
| Neon project | `gst-invoicing` |
| Branch | **production** (Default) |
| Endpoint | `ep-falling-heart-b30zs37h` (ap-southeast-1) |
| Database / schema | `neondb` / `public` |
| STEP 2 committed | **2026-12-16 08:27:02.881678+00** (13:57 IST), 12 statements, ~69 ms |
| Migrations | 53 → **54** |
| Baseline compared against | `STEP-1-OUTPUT-production-2026-12-16.md` |

## It was rehearsed on a branch first

STEP 2 was run on a throwaway Neon branch — `phase2-asset-c…`
(`br-divine-feather-b33uxkat`) — at **07:32:40.960669+00**, and STEP 3 was
run there and came back clean. Only then was STEP 2 applied to production at
**08:27:02**. The two `applied_at` values are the proof these were separate
runs on separate databases. This is what STEP 2's own "BEFORE YOU RUN IT"
section advises, and it is the pattern to repeat.

---

## V1 — the tracking row

```json
[{
  "id": "migration_asset_capitalisation",
  "filename": "migration_asset_capitalisation.sql",
  "checksum": "00f9a821c429",
  "baselined": false,
  "applied_at": "2026-12-16 08:27:02.881678+00",
  "checksum_check": "checksum OK"
}, {
  "id": "migration_asset_register",
  "filename": "migration_asset_register.sql",
  "checksum": "c2c4ea59dec3",
  "baselined": false,
  "applied_at": "2026-12-11 05:28:52.660546+00",
  "checksum_check": "(Phase 1, for context)"
}]
```

Two rows as required. `checksum OK` — the recorded sha256 matches
`migration_asset_capitalisation.sql` on disk, so a later `npm run migrate`
will see this migration as done rather than refusing with a checksum
mismatch. `baselined: false` on both: each genuinely ran here.

**Do not edit `migration_asset_capitalisation.sql` from now on**, not even a
comment. `migrator.js` compares the file against this recorded checksum and
refuses to run at all if they differ. The `itc_treatment` CHECK, when the CA
settles the vocabulary, ships as its own migration.

## V2 — no migration recorded twice

0 rows. As expected.

## V3 — column count

```json
[{ "assets_columns": 38, "phase2_columns": 12 }]
```

26 (Phase 1) + 12 = **38**. Exactly as predicted from STEP 1's PF1.

## V3b — the 12 new columns

All 12 present, every one `is_nullable: YES` with `column_default: null`,
which is what makes this a catalogue change rather than a table rewrite.

| column | type | nullable | default |
|---|---|---|---|
| capitalised_at | timestamp with time zone | YES | — |
| capitalised_by | uuid | YES | — |
| capitalised_from | text | YES | — |
| intended_use | text | YES | — |
| itc_claimed_period | text | YES | — |
| itc_note | text | YES | — |
| itc_treatment | text | YES | — |
| purchase_gst_amount | numeric(15,2) | YES | — |
| purchase_gst_percentage | numeric(5,2) | YES | — |
| purchase_line_key | text | YES | — |
| purchase_taxable_value | numeric(15,2) | YES | — |
| stock_movement_id | uuid | YES | — |

Every type matches the migration's declaration, including all three
numeric precisions.

## V4 — the widened serial constraint

```json
[{
  "conname": "stock_serials_serial_no_check",
  "definition": "CHECK ((btrim(serial_no) <> ''::text))",
  "reading": "NOT WIDENED - tell me"
}, {
  "conname": "stock_serials_status_check",
  "definition": "CHECK ((status = ANY (ARRAY['AVAILABLE'::text, 'SOLD'::text, 'RETURNED'::text, 'RETURNED_TO_SUPPLIER'::text, 'DAMAGED'::text, 'SCRAPPED'::text, 'IN_USE'::text])))",
  "reading": "widened as expected"
}]
```

`stock_serials_status_check` now permits **seven** values: all six originals
kept, `IN_USE` added. Nothing removed.

### The "NOT WIDENED - tell me" line is a FALSE ALARM

It is the mirror image of the PF4 defect recorded in the STEP 1 output file,
and it is harmless. V4 selects **every** CHECK constraint on `stock_serials`
(`contype='c'`), not only the status one, and its `CASE` tests only for the
presence of `IN_USE` — so it stamps "NOT WIDENED" onto
`stock_serials_serial_no_check`, **which was never meant to be widened**.
That constraint is the blank-serial rule, and the migration never names it.

Proof it was untouched — the definition before and after:

| | definition |
|---|---|
| STEP 1, PF4 (before) | `CHECK ((btrim(serial_no) <> ''::text))` |
| STEP 3, V4 (after) | `CHECK ((btrim(serial_no) <> ''::text))` |

Byte-identical. **Both packs' PF4/V4 queries should be corrected before they
are reused for a later phase**; the databases were right both times.

## V5 — the four new CHECK constraints on assets

All four present with the expected definitions:

- `assets_capitalised_from_values` — NULL, `purchase` or `stock`
- `assets_intended_use_values` — NULL, `wholly_taxable`, `mixed`, `exempt`, `non_business`
- `assets_itc_period_shape` — NULL or `^[0-9]{4}-[0-9]{2}$`
- `assets_purchase_tax_nonneg` — the three money columns NULL or `>= 0`

## V5b — Phase 1's CHECKs survived

All four still present and unchanged: `asset_categories_rate_range`,
`assets_in_service_after_purchase`, `assets_purchase_cost_nonneg`,
`assets_status_values`.

## V6 — the itc_treatment CHECK is absent

0 rows, as intended. The permitted vocabulary is a tax question the CA has
not answered; the application validates the list and the database does not.

## V7 — the three new indexes

All three created and **all three partial**, which is the critical property:

| index | reading |
|---|---|
| `idx_assets_capitalised` — `(user_id, capitalised_from, capitalised_at) WHERE capitalised_from IS NOT NULL` | partial - correct |
| `uq_assets_purchase_line` — UNIQUE `(user_id, purchase_line_key) WHERE purchase_line_key IS NOT NULL` | partial - correct |
| `uq_assets_serial` — UNIQUE `(user_id, serial_id) WHERE serial_id IS NOT NULL` | partial - correct |

A non-partial `uq_assets_serial` would have allowed only one asset per
company with a NULL serial, breaking every hand-typed asset after the first.

## V7b — every index on assets

**11 rows**, exactly as expected (Phase 1's 7 + `assets_pkey` + the 3 new):
`assets_pkey`, `idx_assets_capitalised`, `idx_assets_location`,
`idx_assets_purchase`, `idx_assets_user`, `idx_assets_user_category`,
`idx_assets_user_status`, `uq_assets_number`, `uq_assets_purchase_line`,
`uq_assets_serial`, `uq_assets_tag`.

## V8 — the two new foreign keys

13 rows on `assets` + `asset_categories`. The two added by this migration:

| constraint | references | on delete |
|---|---|---|
| `assets_capitalised_by_fkey` | users | **SET NULL** |
| `assets_stock_movement_id_fkey` | stock_movements | **SET NULL** |

SET NULL on both, so an employee leaving or a movement being removed cannot
take an asset's history with it.

## V8b — foreign key shape on assets + asset_categories

```json
[{ "total_fks": 13, "restrict_fks": 3, "set_null_fks": 10, "cascade_fks": 0 }]
```

Expected 13 / 3 / 10 / 0. **`cascade_fks = 0`.**

## V9 — foreign keys to users(id), whole database

```json
[{ "restrict_fks_to_users": 53, "set_null_fks_to_users": 56, "cascade_fks_to_users": 0 }]
```

| | STEP 1 | STEP 3 | expected |
|---|---|---|---|
| RESTRICT | 53 | **53** | unchanged |
| SET NULL | 55 | **56** | +1 (`capitalised_by`) |
| **CASCADE** | 0 | **0** | **still 0** |

Exactly the predicted delta. The ZERO DATA LOSS guard is intact: no
single-column foreign key to `users(id)` cascade-deletes, so deleting a user
still cannot wipe a company's GST history.

## V10 — nothing was backfilled

```json
[{
  "capitalised_from_set": 0, "capitalised_at_set": 0, "capitalised_by_set": 0,
  "purchase_line_key_set": 0, "stock_movement_id_set": 0, "taxable_value_set": 0,
  "gst_percentage_set": 0, "gst_amount_set": 0, "itc_treatment_set": 0,
  "itc_period_set": 0, "intended_use_set": 0, "itc_note_set": 0
}]
```

All twelve zero. The migration added the ability to record a capitalisation;
it invented none.

## V11 — row counts, against the STEP 1 baseline

```json
[{
  "users": 2, "profiles": 2, "b2b_invoices": 71, "b2c_invoices": 242,
  "purchases": 180, "purchase_items": 403, "purchase_orders": 2,
  "payments": 514, "products": 375, "stock_locations": 1, "stock_serials": 0,
  "stock_movements": 55, "vendors": 5, "customers": 1, "expenses": 2,
  "assets": 0, "asset_categories": 0, "document_audit_log": 261
}]
```

**All 18 identical to PF8.** Zero drift.

## V12 — money, and the migration count

```json
[{ "total_payments": 25289094.00, "total_purchases": 9760005.00, "migrations_recorded": 54 }]
```

| measure | STEP 1 | STEP 3 | |
|---|---|---|---|
| total_payments | 25,289,094.00 | **25,289,094.00** | identical to the paisa |
| total_purchases | 9,760,005.00 | **9,760,005.00** | identical to the paisa |
| migrations_recorded | 53 | **54** | +1, this migration |

## V13 — the migration permitted IN_USE without writing one

```json
[{ "in_use_units": 0, "total_units": 0 }]
```

The status breakdown returned no rows, matching PF9. `in_use_units = 0`.
The constraint now **permits** `IN_USE`; nothing **set** it. The first
IN_USE unit should appear only when somebody capitalises one in the
application, after Gate D.

---

## Result: Gate A COMPLETE

| check | result |
|---|---|
| V1 tracking row, checksum | OK |
| V2 no duplicate migration rows | OK |
| V3 / V3b columns 38, 12 new, all nullable | OK |
| V4 serial constraint widened to 7 values | OK |
| V5 / V5b new CHECKs added, Phase 1's intact | OK |
| V6 itc_treatment CHECK absent | OK |
| V7 / V7b 3 partial indexes, 11 total | OK |
| V8 / V8b 13 FKs, 0 CASCADE | OK |
| V9 53 RESTRICT / 56 SET NULL / 0 CASCADE | OK |
| V10 nothing backfilled | OK |
| V11 all 18 row counts unchanged | OK |
| V12 both money totals unchanged, migrations 54 | OK |
| V13 no IN_USE unit written | OK |

**The production schema is ready for the Phase 2 application code.**

## What has NOT happened

- The Phase 2 **application code is still uncommitted** in the working tree:
  30 modified files (content hash
  `cd4cd32680079cbdbc48b23019d449bd6fa3d58a50762a5a3454b014eeafa4dd`) plus
  `server/src/services/asset-capitalisation.js` and its two test files.
- `main` = `origin/main` = `origin/hostinger-deploy` = `61796a6`.
- Gate D (full regression gate, commit, push, deploy) has not run.

Schema now leads code, which is the safe direction: the database tolerates
the old code, and the new code will find its columns waiting.

## Known issue to fix before the next phase

The PF4 / V4 queries in this pack mislabel `stock_serials_serial_no_check`
(see V4 above). Correct them before copying this pack as the template for
Phase 3.
