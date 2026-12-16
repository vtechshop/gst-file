# STEP 1 output — production, 16 December 2026

Phase 2, Asset capitalisation. Captured from the Neon SQL Editor **before**
the migration was applied. **Verdict: GO.**

| | |
|---|---|
| Database | `neondb` |
| Schema | `public` |
| **Neon endpoint** | **`ep-falling-heart-b30zs37h`** (ap-southeast-1) |
| Migrations recorded | 53 |
| Captured | 16 December 2026 |
| Guards | `prod-sql/phase2-asset-capitalisation/STEP-1-preflight-go-no-go.sql` (sha256 `d27c0162e687ff1545c9e8b092f1d85f98a5f436e295c67402b3a38b84ae7ea2`) |
| For migration | `server/db/migrations/migration_asset_capitalisation.sql` (176 lines, 9616 bytes, sha256 `00f9a821c4297eedf8d17f43277f001c6f717bf66cf67443056da1e4e1f96807`) |

Identity was confirmed separately before STEP 1 was run: endpoint
`ep-falling-heart-b30zs37h`, 53 migrations applied,
`migration_invoice_return_adjustments` present,
`migration_asset_capitalisation` absent. `current_database()` alone cannot
distinguish this project from the second Neon project (us-east-2), which also
uses the name `neondb`; the endpoint ID above is the proof.

This file is the fixed baseline. STEP 3 is compared against the numbers
below, digit for digit.

---

## PF1 — state, exactly as returned

```json
[{
  "database": "neondb",
  "schema": "public",
  "assets_table": 1,
  "assets_columns_now": 26,
  "phase2_columns_present": 0,
  "fk_target_tables": 3,
  "serial_check_has_in_use": 0,
  "our_constraint_names_taken": 0,
  "our_index_names_taken": 0,
  "schema_migrations_table": 1,
  "phase1_recorded": 1,
  "restrict_fks_to_users": 53,
  "set_null_fks_to_users": 55,
  "cascade_fks_to_users": 0
}]
```

| field | value | expected | |
|---|---|---|---|
| database | `neondb` | `neondb` | OK |
| schema | `public` | `public` | OK |
| assets_table | 1 | 1 | OK — Phase 1 applied |
| assets_columns_now | 26 | 26 | OK — matches the committed Phase 1 schema column-for-column, no drift |
| phase2_columns_present | 0 | 0 | OK — not applied |
| fk_target_tables | 3 | 3 | OK — users, stock_movements, stock_serials all present |
| serial_check_has_in_use | 0 | 0 | OK — not yet widened |
| our_constraint_names_taken | 0 | 0 | OK — no name collision |
| our_index_names_taken | 0 | 0 | OK — no name collision |
| schema_migrations_table | 1 | 1 | OK |
| phase1_recorded | 1 | 1 | OK |
| **restrict_fks_to_users** | **53** | — | STEP 3 V9 must read **53**, UNCHANGED |
| **set_null_fks_to_users** | **55** | — | STEP 3 V9 must read **56** (+1, `capitalised_by`) |
| **cascade_fks_to_users** | **0** | 0 | STEP 3 V9 must still read **0** |

`cascade_fks_to_users = 0` confirms the ZERO DATA LOSS guard is intact: no
single-column foreign key to `users(id)` cascade-deletes. Phase 2 adds one
more `ON DELETE SET NULL` (`assets.capitalised_by`) and no CASCADE.

Continuity with Phase 1: the Phase 1 record of 11 Dec 2026 predicted 52
RESTRICT and 54 SET NULL after that migration. Today's 53 and 55 are those
numbers plus the one RESTRICT and one SET NULL added by
`migration_invoice_return_adjustments` (applied 15 Dec 2026). The chain of
custody is unbroken.

## PF2 — verdict

```json
[{
  "verdict": "GO - Phase 1 is applied, none of the 12 columns exists, the serial CHECK is present and does not yet permit IN_USE, no constraint or index name is taken, and no existing asset carries a serial_id. Run STEP-2-apply-asset-capitalisation.sql."
}]
```

> **GO** — Phase 1 is applied, none of the 12 columns exists, the serial
> CHECK is present and does not yet permit IN_USE, no constraint or index
> name is taken, and no existing asset carries a serial_id. Run
> STEP-2-apply-asset-capitalisation.sql.

## PF3 — migration bookkeeping

```json
[{
  "id": "migration_asset_register",
  "filename": "migration_asset_register.sql",
  "checksum": "c2c4ea59dec3",
  "baselined": false,
  "applied_at": "2026-12-11 05:28:52.660546+00"
}]
```

One row, as required. Phase 1 is recorded and was genuinely executed
(`baselined: false`, not back-dated). `migration_asset_capitalisation` is
**absent**, confirming Phase 2 has not been applied.

## PF4 — the constraint being dropped and re-created

```json
[{
  "conname": "stock_serials_serial_no_check",
  "current_definition": "CHECK ((btrim(serial_no) <> ''::text))",
  "reading": "as expected - the six-value constraint"
}, {
  "conname": "stock_serials_status_check",
  "current_definition": "CHECK ((status = ANY (ARRAY['AVAILABLE'::text, 'SOLD'::text, 'RETURNED'::text, 'RETURNED_TO_SUPPLIER'::text, 'DAMAGED'::text, 'SCRAPPED'::text])))",
  "reading": "as expected - the six-value constraint"
}]
```

### CLARIFICATION — two CHECK constraints exist; only one is widened

STEP 1's header stated *"EXPECTED: exactly 1 row"*. Production returned
**two**. **The database is correct; the expectation in the query was wrong.**
`stock_serials` legitimately carries two CHECK constraints:

| constraint | definition | does STEP 2 touch it? |
|---|---|---|
| `stock_serials_status_check` | the six permitted status values | **YES — dropped and re-created, widened by one value** |
| `stock_serials_serial_no_check` | `CHECK (btrim(serial_no) <> '')` — a serial number may not be blank | **NO — never referenced** |

Two defects in the PF4 query itself, both cosmetic, neither affecting any
gate:

1. It filters every CHECK constraint on the table (`contype='c'`), not only
   the status one, so two rows is the correct result for this database. The
   "exactly 1 row" expectation was mistaken.
2. Its `CASE` tests only for the presence of `IN_USE`, so the `ELSE` branch
   printed *"as expected - the six-value constraint"* against
   `stock_serials_serial_no_check`, **which is not the six-value
   constraint**. That label is wrong and should be ignored.

No gate reads PF4's text. PF2's gate counts by exact constraint name
(`stock_serials_status_check` → 1) and was correct.

Verified directly against the migration:

- STEP 2 contains **exactly one** `DROP CONSTRAINT`, naming
  `stock_serials_status_check`.
- `serial_no_check` appears **0 times** in STEP 2 and 0 times in the rollback
  script. The blank-serial rule survives the migration untouched.

Value-by-value comparison of the constraint being replaced:

| value | production today | after STEP 2 |
|---|---|---|
| AVAILABLE | yes | yes |
| SOLD | yes | yes |
| RETURNED | yes | yes |
| RETURNED_TO_SUPPLIER | yes | yes |
| DAMAGED | yes | yes |
| SCRAPPED | yes | yes |
| IN_USE | — | **added** |

Nothing is removed. The new rule is strictly wider than the old one, so the
validation scan cannot fail on existing rows.

## PF5 / PF5b — the one check that could fail on the data

PF5 returned **0 rows** (no duplicate `(user_id, serial_id)` pair).

```json
[{
  "assets_with_a_serial": 0,
  "duplicate_pairs": 0
}]
```

`uq_assets_serial` will be built over zero rows. The single failure mode
identified in the STEP 1 header cannot occur.

## PF6 — name collisions

Not required. PF1 reported `our_constraint_names_taken = 0` and
`our_index_names_taken = 0`, and PF2 did not route to PF6.

## PF7 — lock cost

```json
[{
  "stock_serials_rows": 0,
  "assets_rows": 0,
  "stock_movements_rows": 55,
  "stock_serials_size": "72 kB",
  "assets_size": "72 kB"
}]
```

`stock_serials` is **empty**. Re-adding its CHECK validates against zero
rows, so the `ACCESS EXCLUSIVE` lock lasts milliseconds. The four CHECKs and
three indexes on `assets` likewise build over zero rows. **No maintenance
window is required.**

## PF8 — baseline row counts

```json
[{
  "users": 2,
  "profiles": 2,
  "b2b_invoices": 71,
  "b2c_invoices": 242,
  "purchases": 180,
  "purchase_items": 403,
  "purchase_orders": 2,
  "payments": 514,
  "products": 375,
  "stock_locations": 1,
  "stock_serials": 0,
  "stock_movements": 55,
  "vendors": 5,
  "customers": 1,
  "expenses": 2,
  "assets": 0,
  "asset_categories": 0,
  "document_audit_log": 261
}]
```

| table | rows | | table | rows |
|---|---|---|---|---|
| users | 2 | | stock_locations | 1 |
| profiles | 2 | | stock_serials | 0 |
| b2b_invoices | 71 | | stock_movements | 55 |
| b2c_invoices | 242 | | vendors | 5 |
| purchases | 180 | | customers | 1 |
| purchase_items | 403 | | expenses | 2 |
| purchase_orders | 2 | | assets | 0 |
| payments | 514 | | asset_categories | 0 |
| products | 375 | | document_audit_log | 261 |

## PF9 — baseline financial totals and serial population

```json
[{
  "total_payments": 25289094.00,
  "total_purchases": 9760005.00,
  "migrations_recorded": 53
}]
```

| measure | value |
|---|---|
| **total_payments** | **25,289,094.00** |
| **total_purchases** | **9,760,005.00** |
| migrations_recorded | 53 |

The status breakdown query returned **no rows**, consistent with
`stock_serials = 0`. There is no `IN_USE` unit today, and the migration
permits that value without writing it — STEP 3 must still show no `IN_USE`
row.

---

## Verdict: GO

| item | status |
|---|---|
| Production identity (`ep-falling-heart-b30zs37h`, 53 migrations) | confirmed |
| STEP 1 strictly read-only (15 statements, all SELECT/WITH) | confirmed |
| STEP 2 DDL identical to the app's migration file | confirmed, 22 items |
| Migration file hash matches the pack's pin | confirmed, `00f9a821…` |
| Phase 1 applied and recorded | yes |
| Phase 2 columns present | 0 of 12 |
| Name collisions | none |
| Duplicate serial pairs | none |
| PF4 discrepancy | resolved — query expectation wrong, database correct |
| CASCADE foreign keys to `users(id)` | 0, guard intact |
| Rows at risk | none; `assets` and `stock_serials` are both empty |
| Lock / downtime | effectively zero |
| Rollback script | present |

**STEP 2 is cleared to run on production. It had not been run at the time
this file was written.**

## Notes for after the migration

1. `asset_categories` is empty, so the capitalisation screen will show an
   empty category dropdown until categories are created. Application-level,
   not a migration concern.
2. `stock_serials` is empty, so `IN_USE` has nothing to apply to on day one.
3. STEP 3 must reproduce every PF8 and PF9 number above exactly, and must
   show 53 RESTRICT / 56 SET NULL / 0 CASCADE foreign keys to `users(id)`.
