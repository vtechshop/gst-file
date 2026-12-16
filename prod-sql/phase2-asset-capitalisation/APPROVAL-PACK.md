# Gate A approval pack — Phase 2 Asset capitalisation production migration

Prepared 11 December 2026. Branch `main`, HEAD
`ceba1841e230f75de8cc508e56c97acf663f13c9`
("fix: stop a refused request claiming the session expired").

**NOTHING HAS BEEN EXECUTED, COMMITTED, PUSHED OR DEPLOYED.** No connection
was made to Neon or to any production system while this pack was written.
This document is for review only.

> **Read section 2 before anything else.** Unlike Phase 1, the Phase 2
> migration **is not committed yet**, and that changes what you must do
> before running STEP 2.

---

## 1. The files in this pack

Location: `C:\Users\Acer\gst-file\prod-sql\phase2-asset-capitalisation\`

| File | sha256 | Writes? |
|---|---|---|
| `STEP-1-preflight-go-no-go.sql` | `d27c0162e687ff1545c9e8b092f1d85f98a5f436e295c67402b3a38b84ae7ea2` | No — read only |
| `STEP-2-apply-asset-capitalisation.sql` | `887aec6c6fb118567b54cf84090f2087d8d6c0fb634cfb3f6e1965fa8b7fac5c` | **Yes** |
| `STEP-3-verify-after.sql` | `ace5d795a1754348136ba71ab6a878f5d7c8597a6e6010ba4546b6b110cc0589` | No — read only |
| `APPROVAL-PACK.md` | this file | No |

Source of truth they are built from:

| Repository file | sha256 | Size |
|---|---|---|
| `server/db/migrations/migration_asset_capitalisation.sql` | `00f9a821c4297eedf8d17f43277f001c6f717bf66cf67443056da1e4e1f96807` | 9616 bytes, 176 lines |
| `server/db/migrations/rollback/migration_asset_capitalisation_rollback.sql` | `7608795a9fab8ae2cae8db59e94fdccf957941025683b19fe55a4f56a05ceb0e` | 4399 bytes, 88 lines |

**The apply file embeds the migration byte for byte.** Proved mechanically,
not by eye: the block between the two `####` banners inside
`STEP-2-apply-asset-capitalisation.sql` was extracted and hashed, and its
sha256 is `00f9a821c429…`, identical to the migration file's. It appears
exactly once, as one unbroken block, and the file contains exactly one
line-initial `BEGIN;` and one `COMMIT;`.

---

## 2. THE CHECKSUM TRAP — the one thing that is different from Phase 1

Phase 1's pack was built from commit `4270af7`, already pushed. **Phase 2's
migration is still uncommitted in your working tree.** It is one of 36
uncommitted files (see section 10).

That matters because of how the runner works. `STEP 2` records
`00f9a821c429…` into `schema_migrations` as the checksum of this migration.
`migrator.js` compares that recorded value against the file on disk on
every later run, and **refuses to run any migration at all** if they differ
("migration file(s) changed after being applied").

So:

> **If `migration_asset_capitalisation.sql` is edited after STEP 2 has run —
> even one comment, even to add the `itc_treatment` CHECK — every future
> `npm run migrate` stops dead until the recorded checksum is corrected by
> hand.**

Two consequences you need to decide about:

1. **Freeze the migration before STEP 2.** Re-hash it immediately before you
   run STEP 2 and confirm it is still `00f9a821c429…`. If it is not, this
   whole pack is stale and I must rebuild it. The command is:
   `sha256sum server/db/migrations/migration_asset_capitalisation.sql`
2. **The `itc_treatment` CHECK must ship as its own migration**, never as an
   edit to this file. That constraint is the one open item waiting on your
   CA (section 8). This is not a style preference — editing this file later
   is precisely the thing the guard above punishes.

---

## 3. What the migration does

It **alters two existing tables**. This is the structural difference from
Phase 1, which only created new ones, and it is why this pack is more
cautious than that one.

### `stock_serials` — one constraint widened

`stock_serials_status_check` is dropped and re-created with one extra
permitted value, `IN_USE`:

```
AVAILABLE, SOLD, RETURNED, RETURNED_TO_SUPPLIER, DAMAGED, SCRAPPED
                                                        → + IN_USE
```

Widening is safe by construction: a row that satisfied the six-value rule
satisfies the seven-value rule. The validation scan cannot fail on existing
data. Narrowing it back is **not** safe, which is why the rollback script
refuses while any unit is still `IN_USE`.

The DROP and the ADD are in the same transaction, so there is no moment
visible to any other session in which `stock_serials` has no status rule.

### `assets` — 12 columns, 4 CHECKs, 3 indexes

| Group | Columns |
|---|---|
| Provenance | `capitalised_from`, `capitalised_at`, `capitalised_by` |
| Stable line identity | `purchase_line_key`, `stock_movement_id` |
| What it cost | `purchase_taxable_value`, `purchase_gst_percentage`, `purchase_gst_amount` |
| Tax position | `itc_treatment`, `itc_claimed_period`, `intended_use`, `itc_note` |

All 12 are **nullable with no DEFAULT**, so Postgres records them in the
catalogue and does not touch a single existing row. `assets` goes from 26
columns to 38.

New CHECKs: `assets_capitalised_from_values`, `assets_intended_use_values`,
`assets_itc_period_shape`, `assets_purchase_tax_nonneg`. Each is guarded by
its own existence check, so re-running is a no-op rather than an error.

New indexes, **all three partial**:

| Index | Unique? | Partial on |
|---|---|---|
| `uq_assets_serial` | Yes | `serial_id IS NOT NULL` |
| `uq_assets_purchase_line` | Yes | `purchase_line_key IS NOT NULL` |
| `idx_assets_capitalised` | No | `capitalised_from IS NOT NULL` |

The partiality is load-bearing. A non-partial `uq_assets_serial` would allow
only one asset in the whole register to have a NULL serial, breaking every
hand-typed asset after the first. STEP 3's V7 refuses to pass if any of the
three loses its `WHERE`.

### What it does NOT do

- No `INSERT`, `UPDATE`, `DELETE` or `TRUNCATE` anywhere.
- No backfill. Every new column arrives NULL on every existing row; STEP 3's
  V10 proves it, column by column.
- It **permits** the `IN_USE` serial status; it never **writes** one. STEP
  3's V13 is the check that distinguishes those two things. The first
  `IN_USE` unit should appear only when somebody capitalises one in the
  application, after Gate D.
- It creates no function and no trigger.
- It does not constrain `itc_treatment` (section 2).

### Locks and duration

This is the part Phase 1's pack did not have to discuss.

| Statement | Lock | Cost |
|---|---|---|
| 12 × `ADD COLUMN` (nullable, no default) | ACCESS EXCLUSIVE on `assets`, momentary | Catalogue only — no row touched |
| `ADD CONSTRAINT` × 1 on `stock_serials` | ACCESS EXCLUSIVE on `stock_serials` | **Full validation scan of every row** |
| `ADD CONSTRAINT` × 4 on `assets` | ACCESS EXCLUSIVE on `assets` | Full scan of `assets` (small) |
| `CREATE INDEX` × 3 on `assets` | ACCESS EXCLUSIVE on `assets` | Index build; two are over near-empty partials |

While a validation scan runs, **nothing else can read or write that table**.
STEP 1's **PF7** reports the row count and on-disk size of `stock_serials`,
`assets` and `stock_movements` so you can size this before you commit to it
rather than discover it afterwards. A CHECK validation runs at well over a
million rows a second on Neon, so a few thousand serials is milliseconds and
needs no maintenance window. If PF7 shows `stock_serials` in the millions,
run STEP 2 when the shop is quiet.

### Ownership stays RESTRICT, and CASCADE stays zero

The two new foreign keys are both `ON DELETE SET NULL`:

- `assets.capitalised_by → users(id)` — an employee leaving must not take the
  asset's history with them. `user_id` remains the company and remains
  RESTRICT.
- `assets.stock_movement_id → stock_movements(id)` — a movement is history;
  removing one must not remove an asset.

STEP 3's **V8b** requires `cascade_fks = 0` across both asset tables, and
**V9** requires the whole-database CASCADE count to `users(id)` to stay at
zero. `migration_cascade_protection.sql` exists to make deleting a `users`
row impossible while it owns business records, and nothing here may weaken
that.

---

## 4. The `schema_migrations` tracking question

### What is verified

Read from `server/src/db/migrator.js`, not assumed:

- The table is **`schema_migrations`**; the runner creates it itself with
  `CREATE TABLE IF NOT EXISTS`. Columns: `id TEXT PRIMARY KEY,
  filename TEXT NOT NULL, checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ DEFAULT now(), execution_ms INTEGER,
  baselined BOOLEAN NOT NULL DEFAULT FALSE`.
- The **id** is the filename without `.sql` → `migration_asset_capitalisation`.
- The **checksum** is the sha256 of the file's contents →
  `00f9a821c4297eedf8d17f43277f001c6f717bf66cf67443056da1e4e1f96807`.
- The runner **refuses to run at all** on a checksum mismatch
  (`checkChecksums`). See section 2.
- The advisory lock is `LOCK_KEY = 4021979`; STEP 2 takes the same one with
  `pg_advisory_xact_lock`, so a deploy that starts a migrate run mid-way
  waits instead of interleaving.
- Ordering comes from `db/migrations/_manifest.json`, which has 53 entries
  with `migration_asset_capitalisation.sql` **last**.

### What is NOT verified, and cannot be from this machine

1. **Whether production's `schema_migrations` contains Phase 1's row.**
   `server/.env` here points at `localhost:5432/gst_invoicing`; there are no
   production credentials in this checkout. STEP 1's **PF3** asks, and
   STEP 2 refuses to run if the table is absent or `assets` does not exist.
2. **Whether production's rows for the earlier 52 migrations are complete.**
   PF1 reports the total count and PF3 checks Phase 1 specifically, because
   Phase 2 depends on it. A full audit of all recorded rows is not part of
   Gate A.
3. **Whether anything other than the runner has written to that table in
   production.** It has — the earlier approval packs inserted tracking rows
   by hand, exactly as this one does. Expected, not a problem.
4. **The actual contents of production's `assets` table.** Phase 1 went live
   on 11 December 2026 and the register may now hold real rows. PF5 and PF7
   are what tell you.

### Why this pack writes the tracking row by hand

Hostinger runs `npm start` and **never runs `prestart`**, so the migration
runner never executes on production. Nobody writes the row unless we do. It
is inserted inside the same transaction as the migration, with
`ON CONFLICT (id) DO NOTHING`, `baselined = FALSE` (it genuinely ran) and
`execution_ms` left NULL (we did not measure it, and inventing a number
would be a lie in the audit trail).

---

## 5. Manual checks you must do in Neon BEFORE running STEP 2

1. **Confirm which database you are connected to.** PF1's first column
   prints `current_database()`. It must be the production database, not a
   branch you forgot you were on — and conversely, for the dry run it must
   be the branch. A Neon branch is a copy-on-write clone and its STEP 3
   output is indistinguishable from production's, so the editor's own
   database selector is the only thing that tells you which you are on.
   I cannot tell from the output. You must.
2. **Take a Neon branch of production first.** Instant, copy-on-write, and
   it is the real rollback. Run STEP 2 and STEP 3 on the branch, confirm
   clean, then run on production. The rollback script is a tidy-up, not a
   net.
3. **Re-hash the migration** immediately before STEP 2 and confirm
   `00f9a821c429…` (section 2).
4. **Read PF4.** It prints the constraint STEP 2 is about to drop. If it
   lists anything but the expected six values, or already lists `IN_USE`,
   stop and send it to me. Dropping a constraint nobody has read is how a
   rule disappears silently.
5. **Read PF5.** If any existing asset rows share a `(user_id, serial_id)`,
   `uq_assets_serial` cannot be built and the migration will roll back.
   This is the only check in the pack that can fail on your real data.
6. **Keep PF1, PF7, PF8 and PF9.** STEP 3 re-runs PF8 and PF9 verbatim and
   every number must match digit for digit, except `migrations_recorded`
   which must be exactly one higher.

---

## 6. Run order

| # | File | Writes? | When |
|---|---|---|---|
| 1 | `STEP-1-preflight-go-no-go.sql` | No | First. Read the PF2 verdict. |
| 2 | — | — | Only if PF2 says **GO**. Otherwise send me PF1 and stop. |
| 3 | `STEP-2-apply-asset-capitalisation.sql` | **Yes** | On a Neon branch first, then production. Paste the whole file; run once. |
| 4 | `STEP-3-verify-after.sql` | No | Immediately after STEP 2 commits. Send me the output. |

If the Neon editor reports an error on STEP 2, **read the error — you are
already rolled back.** There is no half-applied state to clean up.

---

## 7. Rollback guidance — NOT EXECUTED, and not approved

`server/db/migrations/rollback/migration_asset_capitalisation_rollback.sql`
exists and has been reviewed, but **running it is not part of Gate A and is
not approved by this pack.**

What it does, in order — and the order is the point:

1. **Refuses first.** A `DO` block raises an exception if any serial is still
   `IN_USE`, before any destructive statement runs. Narrowing the status
   CHECK while an `IN_USE` row exists would fail on the constraint and leave
   the rollback half-applied, so the refusal has to come first.
2. Reports, as a NOTICE, how many assets would lose their provenance.
3. Drops the three indexes, then the four constraints, then the 12 columns.
4. **Narrows the serial CHECK last**, once every `IN_USE` row is necessarily
   gone.

**It is lossy.** Dropping those 12 columns discards every recorded
capitalisation — which bill an asset came from, what it cost, and the ITC
position your CA signed off. The Neon branch from section 5 is the real
rollback; this script is for tidying a dry run, not for undoing a
production migration you have since used.

---

## 8. The open question this migration deliberately leaves open

`itc_treatment` has **no CHECK constraint**. The application validates five
values — `claimed_as_input`, `claimed_as_capital_goods`,
`not_claimed_gst_in_cost`, `blocked_17_5`, `for_review` — and the database
accepts any text.

That is deliberate and it is waiting on your CA, along with the treatment of
exempt supplies, non-business use and §17(5) items. A CHECK written before
that answer would have to be dropped and re-created on a table holding live
asset data, and — per section 2 — could not be added to this migration
without breaking the checksum guard. So it ships as its own small migration
once the vocabulary is settled. STEP 3's **V6** asserts the constraint is
absent, so nobody adds it early by accident.

---

## 9. Risks

| Risk | Assessment |
|---|---|
| Existing data changed | Very low. No DML in the migration. V10, V11, V12 prove it after the fact. |
| Lock blocks live traffic | **Real but measurable.** Sized by PF7 before you run. The `stock_serials` CHECK revalidation is the only scan over a table with meaningful volume. |
| `uq_assets_serial` fails on real data | **The only data-dependent failure.** Caught by PF5 before, and by STEP 2's guard during — with a sentence, not a raw unique-violation. |
| Wrong database | Mitigated by STEP 2's guard (refuses without `schema_migrations`, without `assets`, without the three FK targets) but **not eliminated** — a Neon branch passes every guard. Section 5 item 1 is yours, not mine. |
| Half-applied schema | Impossible. One transaction, one `BEGIN`, one `COMMIT`. |
| Migration edited after STEP 2 | **The live risk.** Section 2. |
| Code deployed before migration | **Would break the live Asset Register.** The code reads these 12 columns and writes `IN_USE`. Gate D must follow STEP 3, never precede it. |

---

## 10. What is still uncommitted locally

Phase 2's application code is **not committed**. `git status` shows 45
entries beyond this pack, of which **34 are the Phase 2 work**:

| Group | Entries |
|---|---|
| Migration + rollback (new) | `migration_asset_capitalisation.sql`, `rollback/migration_asset_capitalisation_rollback.sql` |
| Schema | `server/db/schema/schema.sql`, `server/db/migrations/_manifest.json` |
| Server (new) | `services/asset-capitalisation.js` |
| Server (modified) | `routes/assets.js`, `routes/purchases.js`, `routes/stock.js`, `services/stock-serials.js` |
| Client | `assets.html`, `asset.html`, `purchase-list.html`, `stock-serials.html`, `stock.html` + `assets.js`, `asset-detail.js`, `purchase-list.js`, `stock-serials.js`, `stock-summary.js` — each with its `server/public` mirror |
| Tests (new) | `asset-capitalisation.test.js`, `asset-capitalisation-page.test.js` |
| Tests (modified) | `asset-register.test.js`, `asset-register-page.test.js`, `stock-serials-guards.test.js`, `bank-accounts.test.js` |

The remaining 10 are unrelated and pre-date this work — `.claude/`,
`.vscode/`, `ASSET-PHASE-2-PLAN.md`, `PROJECT_AUDIT_REPORT.md`, and six
loose diagnostic/verification scripts from earlier production work. **None
of them belongs in the Gate B commit**, and `git add -A` must not be used.

One of the modified test files, `bank-accounts.test.js`, is not Phase 2 work
either: its `BAS15` cache-key assertion was changed from an equality to a
floor during the session-expiry fix. It can go in the Gate B commit or its
own; it is independent of this migration.

The session-expiry fix that went live today (`ceba184`) was committed
**without** any of it, specifically so Phase 2 would not reach production
ahead of this migration. Five pages carry both changes; for those, the live
commit holds the cache-key bump only.

Local verification, for the record: `npm run test:full` →
**2323 tests, 2323 pass, 0 fail, nothing skipped** (117 files, 4m 31s),
including 25 behavioural and 19 static tests for capitalisation.

---

## 11. The gates after this one

| Gate | What | Status |
|---|---|---|
| **A** | This pack: preflight, apply, verify on Neon | **Awaiting your approval** |
| **B** | Commit the Phase 2 work and push `origin/main` | Needs separate approval |
| **C** | Fast-forward `origin/hostinger-deploy` from `main` | Needs separate approval |
| **D** | Confirm the live site serves the new code and the register works | After C |

**Gate A must complete before Gate B.** The deployed code reads the 12
columns this migration adds and writes the `IN_USE` status its widened
constraint permits; deploying first takes the live Asset Register down
rather than merely hiding a feature.

---

## 12. What I need from you to proceed

Run STEP 1 on production and send me:

- the **PF1** row,
- the **PF2** verdict,
- **PF4** (the constraint about to be dropped),
- **PF5b** (the two numbers),
- **PF7** (the lock sizing),
- **PF8** and **PF9** (the baselines — keep your own copy too).

I will read them and tell you whether STEP 2 is safe to run, or what to look
at instead. I will not tell you which database you ran them on — only you
can know that.
