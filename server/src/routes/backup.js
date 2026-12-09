// Backs Settings' "Backup Data / Restore Data / Clear All" buttons
// (js/backup.js on the frontend, formerly js/localdb.js's DB_TABLES
// functions that read/wrote localStorage directly). Same JSON shape the
// old client-side exportLocalBackup() already produced, now scoped per
// user against Postgres instead of the whole browser's localStorage.
const express = require('express');
const pool = require('../config/pool');
const { requireAuth } = require('../middleware/auth');
const { asyncRoute, AppError } = require('../middleware/errorHandler');
const { employeeTableExists } = require('../middleware/access');

const router = express.Router();
router.use(requireAuth);

// Keep in sync with js/backup.js's DB_TABLES — deliberately excludes
// `profiles` (identity/settings, not "data" in the backup/restore sense).
// Also the restore order: a parent is written before anything that links to it.
const DB_TABLES = ['b2b_invoices', 'b2c_invoices', 'b2b_hsn', 'b2c_hsn', 'customers', 'cdn_notes', 'products', 'import_mappings', 'invoice_items', 'payments'];

/* ==========================================================================
 * RESTORE IS AN UPLOAD OF SQL IDENTIFIERS — SO NONE OF THEM IS TRUSTED
 * ==========================================================================
 *
 * The restore used to take every key of every uploaded row and paste it into
 * `INSERT INTO t (<keys>)` as a column name. A key is attacker-controlled
 * text, so a crafted backup could carry SQL in it — read another company's
 * rows, the users table, anything the application's database role can see.
 * Registration is open, so "anyone with an account" meant anyone.
 *
 * Now nothing from the file ever reaches the SQL text:
 *
 *   - TABLES come from DB_TABLES above, nowhere else. A key in the file that
 *     is not one of them is refused (metadata keys starting "_" are ignored).
 *   - COLUMNS must be real, insertable columns of that table, read from the
 *     database's own catalogue (so a backup exported after a migration still
 *     restores), AND match a strict lowercase identifier pattern. Anything
 *     else is refused — never skipped quietly.
 *   - Both are double-quoted only after passing those checks; every VALUE is
 *     a bound parameter.
 *   - The whole file is checked BEFORE the transaction opens, so a refused
 *     backup has deleted and written nothing.
 *
 * Ownership is the server's, never the file's: `user_id` in a row is ignored
 * and replaced by the signed-in company; `created_by` is kept only when it
 * names this company or one of its own employees; a row may not reuse an id
 * that belongs to another company; and a link from an imported row to a
 * record of ANOTHER company rolls the whole restore back.
 */

const SUPPORTED_VERSIONS = new Set(['1.0']);
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const META_KEY = /^_[a-z_]{1,40}$/;
const OWNER_COLUMN = 'user_id';
const AUTHOR_COLUMN = 'created_by';

/**
 * Links from a restored row to another record. A plain foreign key does not
 * check that the target belongs to the same company, and these polymorphic
 * ones have no foreign key at all — so they are checked here, after the rows
 * are written and before COMMIT.
 */
const LINKS = [
  { table: 'invoice_items', column: 'product_id', targets: ['products'] },
  { table: 'invoice_items', column: 'invoice_id', targets: ['b2b_invoices', 'b2c_invoices'] },
  { table: 'payments', column: 'invoice_id', targets: ['b2b_invoices', 'b2c_invoices', 'purchases'] },
  { table: 'cdn_notes', column: 'original_invoice_id', targets: ['b2b_invoices', 'b2c_invoices'] },
  { table: 'b2b_hsn', column: 'source_invoice_id', targets: ['b2b_invoices', 'b2c_invoices'] },
  { table: 'b2c_hsn', column: 'source_invoice_id', targets: ['b2b_invoices', 'b2c_invoices'] },
];

const quoteIdent = (name) => {
  // Defence in depth: only ever reached with a name already checked against
  // the allow-list and IDENTIFIER, which together rule out quotes.
  if (!IDENTIFIER.test(name)) throw new Error('Refusing to quote an unchecked identifier');
  return `"${name}"`;
};

const invalidBackup = (message) => new AppError(400, message, 'invalid_backup');

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

/**
 * The insertable columns of each backup table, from the catalogue of the
 * schema the application is connected to. Server data, not request data.
 *
 * @returns {Promise<Map<string, Set<string>>>}
 */
async function loadColumnAllowList(db) {
  const { rows } = await db.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND table_name = ANY($1::text[])
        AND is_generated = 'NEVER'`,
    [DB_TABLES]);
  const allow = new Map(DB_TABLES.map((t) => [t, new Set()]));
  for (const { table_name: table, column_name: column } of rows) {
    if (allow.has(table) && IDENTIFIER.test(column)) allow.get(table).add(column);
  }
  return allow;
}

/**
 * Check an uploaded backup against the allow-list and turn it into a plan.
 * Throws a 400 for anything it does not recognise; never runs SQL.
 *
 * @param {unknown} backup  the parsed request body
 * @param {Map<string, Set<string>>} allow  table -> permitted columns
 * @returns {{ table: string, rows: { columns: string[], values: unknown[] }[] }[]}
 */
function planRestore(backup, allow) {
  if (!isPlainObject(backup)) throw invalidBackup('Invalid backup file.');
  if (!SUPPORTED_VERSIONS.has(backup._version)) {
    throw invalidBackup(backup._version ? 'This backup version is not supported.' : 'Invalid backup file.');
  }

  for (const key of Object.keys(backup)) {
    if (key.startsWith('_')) {
      if (!META_KEY.test(key)) throw invalidBackup('The backup contains an unrecognised entry.');
      continue;
    }
    if (!DB_TABLES.includes(key)) {
      throw invalidBackup(IDENTIFIER.test(key)
        ? `The backup contains an unknown table: ${key}.`
        : 'The backup contains an unrecognised entry.');
    }
  }

  return DB_TABLES.map((table) => {
    const incoming = backup[table];
    if (incoming === undefined) return { table, rows: [] };
    if (!Array.isArray(incoming)) throw invalidBackup(`"${table}" in the backup is not a list of records.`);
    const permitted = allow.get(table);
    if (!permitted || permitted.size === 0) throw invalidBackup(`"${table}" cannot be restored on this server.`);

    const rows = incoming.map((row, index) => {
      if (!isPlainObject(row)) throw invalidBackup(`Record ${index + 1} in "${table}" is not a valid record.`);
      const columns = [];
      const values = [];
      for (const key of Object.keys(row)) {
        if (!IDENTIFIER.test(key) || !permitted.has(key)) {
          throw invalidBackup(IDENTIFIER.test(key)
            ? `Record ${index + 1} in "${table}" has an unknown field: ${key}.`
            : `Record ${index + 1} in "${table}" has an invalid field name.`);
        }
        // Ownership is never taken from the file.
        if (key === OWNER_COLUMN) continue;
        columns.push(key);
        values.push(row[key]);
      }
      return { columns, values };
    });
    return { table, rows };
  });
}

/** One parameterised INSERT, with the owner forced to the signed-in company. */
function buildInsert(table, { columns, values }, companyId) {
  if (!DB_TABLES.includes(table)) throw new Error('Refusing to insert into an unlisted table');
  const allColumns = [...columns, OWNER_COLUMN];
  const allValues = [...values, companyId];
  const placeholders = allValues.map((_, i) => `$${i + 1}`).join(',');
  return {
    text: `INSERT INTO ${quoteIdent(table)} (${allColumns.map(quoteIdent).join(',')}) VALUES (${placeholders})`,
    values: allValues,
  };
}

/**
 * The company a restore writes into. Only an Admin may restore, and for an
 * Admin the company is their own account: loadAccount's owner and the token's
 * subject must agree. Any disagreement is refused rather than guessed at.
 */
function companyIdForRestore(req) {
  const owner = req.accountOwnerId ? String(req.accountOwnerId) : null;
  const subject = req.userId ? String(req.userId) : null;
  if (req.isAdmin !== true || !owner || !subject || owner !== subject) {
    throw new AppError(403, 'Only an administrator can restore a backup.', 'admin_only');
  }
  return owner;
}

/** Who may appear as `created_by`: this company and its own employee logins. */
async function permittedAuthors(db, companyId) {
  const authors = new Set([companyId]);
  if (await employeeTableExists()) {
    const { rows } = await db.query('SELECT user_id FROM employee_accounts WHERE owner_user_id = $1', [companyId]);
    for (const { user_id: userId } of rows) authors.add(String(userId));
  }
  return authors;
}

router.get('/export', asyncRoute(async (req, res) => {
  const backup = { _version: '1.0', _exported_at: new Date().toISOString() };
  for (const table of DB_TABLES) {
    const { rows } = await pool.query(`SELECT * FROM ${table} WHERE user_id = $1`, [req.userId]);
    backup[table] = rows;
  }
  res.json(backup);
}));

// Lightweight companion to /export — the Dashboard's "Local Storage"
// stat bar and Settings' "Data Storage" tile only ever need row counts,
// never the full rows. COUNT(*) per table instead of SELECT * avoids
// pulling (and JSON-serializing) the user's entire dataset just to
// display a handful of numbers.
router.get('/counts', asyncRoute(async (req, res) => {
  const counts = {};
  for (const table of DB_TABLES) {
    const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE user_id = $1`, [req.userId]);
    counts[table] = rows[0].n;
  }
  res.json(counts);
}));

router.post('/import', asyncRoute(async (req, res) => {
  // Admin-only, and the company is resolved from the session — before any
  // database work, so a refused caller costs nothing.
  const companyId = companyIdForRestore(req);

  const client = await pool.connect();
  let count = 0;
  let authorsCleared = 0;
  let inTransaction = false;
  try {
    // Validate the WHOLE file before the transaction opens: a refused backup
    // deletes and writes nothing.
    const allow = await loadColumnAllowList(client);
    const plan = planRestore(req.body, allow);
    const authors = await permittedAuthors(client, companyId);
    const existingTables = new Set((await client.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name = ANY($1::text[])`,
      [[...new Set(LINKS.flatMap((l) => l.targets))]])).rows.map((r) => r.table_name));

    await client.query('BEGIN');
    inTransaction = true;

    for (const { table, rows } of plan) {
      // Replace semantics (matches the old localStorage behavior of
      // wholesale-overwriting a table) — but scoped to this company only,
      // never touching any other company's rows in the shared database.
      await client.query(`DELETE FROM ${quoteIdent(table)} WHERE ${quoteIdent(OWNER_COLUMN)} = $1`, [companyId]);

      // A record id that already belongs to ANOTHER company is not ours to
      // re-create. Checked after our own rows are cleared, so restoring this
      // company's own backup over itself still works.
      const ids = rows
        .map(({ columns, values }) => values[columns.indexOf('id')])
        .filter((id) => id !== undefined && id !== null)
        .map(String);
      if (ids.length) {
        const { rows: foreign } = await client.query(
          `SELECT 1 FROM ${quoteIdent(table)}
            WHERE ${quoteIdent('id')}::text = ANY($1::text[]) AND ${quoteIdent(OWNER_COLUMN)} <> $2 LIMIT 1`,
          [ids, companyId]);
        if (foreign.length) {
          throw new AppError(409, 'This backup contains records that belong to another account. Nothing was restored.', 'backup_foreign_records');
        }
      }

      for (const row of rows) {
        const authorAt = row.columns.indexOf(AUTHOR_COLUMN);
        if (authorAt >= 0 && row.values[authorAt] !== null && !authors.has(String(row.values[authorAt]))) {
          // Attribution to someone outside this company is not kept: it
          // would name a stranger as the author of this company's record.
          row.values[authorAt] = null;
          authorsCleared += 1;
        }
        const insert = buildInsert(table, row, companyId);
        await client.query(insert.text, insert.values);
        count++;
      }
    }

    // No restored row may point at ANOTHER company's record.
    for (const link of LINKS) {
      if (!allow.get(link.table)?.has(link.column)) continue;
      const targets = link.targets.filter((t) => existingTables.has(t));
      if (!targets.length) continue;
      const col = `c.${quoteIdent(link.column)}`;
      const foreignTarget = targets.map((t) =>
        `EXISTS (SELECT 1 FROM ${quoteIdent(t)} x
                  WHERE x.${quoteIdent('id')}::text = ${col}::text AND x.${quoteIdent(OWNER_COLUMN)} <> $1)`).join(' OR ');
      const { rows: crossing } = await client.query(
        `SELECT 1 FROM ${quoteIdent(link.table)} c
          WHERE c.${quoteIdent(OWNER_COLUMN)} = $1 AND ${col} IS NOT NULL AND (${foreignTarget})
          LIMIT 1`,
        [companyId]);
      if (crossing.length) {
        throw new AppError(400, 'This backup links to records that are not part of this account. Nothing was restored.', 'backup_foreign_link');
      }
    }

    await client.query('COMMIT');
    inTransaction = false;
    res.json({ restoredCount: count, authorsCleared });
  } catch (err) {
    if (inTransaction) await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

router.delete('/all-data', asyncRoute(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const table of DB_TABLES) {
      await client.query(`DELETE FROM ${table} WHERE user_id = $1`, [req.userId]);
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

module.exports = router;
// For the regression tests: the pure parts of the restore, no database.
module.exports.__testing = Object.freeze({
  DB_TABLES, LINKS, IDENTIFIER, planRestore, buildInsert, quoteIdent, companyIdForRestore, loadColumnAllowList,
});
