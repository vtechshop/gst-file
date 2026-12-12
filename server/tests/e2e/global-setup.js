// Stands up the isolated world once, before any spec runs: migrate the
// scratch database, seed deterministic rows, start the real server, and
// leave the port and the session token where the specs can find them.
//
// Seeded data is fixed, so an assertion can name a figure. The quotation is
// the one from the brief this feature was built against: 1,750 total, with a
// quoted advance TERM of 500 that must never be read as money received.
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const jwt = require('jsonwebtoken');
const {
  requireScratchDatabase, freePort, startServer, writeState
} = require('./harness');

const SCHEMA = path.join(__dirname, '..', '..', 'db', 'schema', 'schema.sql');

// Fixed ids and numbers, so a failure names a row rather than "some record".
const SEED = {
  user: { email: 'e2e@scratch.test' },
  other: { email: 'e2e-other@scratch.test' },
  // 1,750 quoted: two lines, 18% GST, intrastate, with a 5% discount on one
  // so the Discount % column has something to show.
  quote: { number: 'PI-E2E-001', total: 1750, taxable: 1483.05, gst: 266.95, advanceTerm: 500 },
  // A second quotation, left entirely unreceipted, for the standalone and
  // cap cases so they never collide with the first.
  spare: { number: 'PI-E2E-002', total: 900 },
  cancelledQuote: { number: 'PI-E2E-003', total: 500 }
};

module.exports = async function globalSetup() {
  const databaseUrl = requireScratchDatabase();
  process.env.DATABASE_URL = databaseUrl;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'e2e-advance-receipt-secret';
  // This suite is not a person. Three viewport projects over one shared
  // server make several hundred API calls a minute, and the production
  // ceiling of 600 per 15 minutes was being reached partway through the run:
  // from there every page opened answered 429 and the specs failed on empty
  // dropdowns rather than on anything they were written to check. Raised for
  // the harness only - see the comment on the limiter in src/app.js.
  process.env.API_RATE_LIMIT = process.env.API_RATE_LIMIT || '100000';

  const db = new Client({ connectionString: databaseUrl });
  await db.connect();

  // On a fresh machine the scratch database is empty and needs the schema; on
  // one the node:test suite has already used, it has it. The file cannot
  // simply be re-applied to find out: it is idempotent for tables and indexes
  // (every CREATE is IF NOT EXISTS) but not for triggers, because Postgres has
  // no CREATE TRIGGER IF NOT EXISTS - so a second application fails on the
  // first one. Asking first is the only way to be right in both cases.
  const { rows: built } = await db.query(
    "SELECT to_regclass('public.receipt_vouchers') IS NOT NULL AS ok");
  if (!built[0].ok) {
    await db.query(fs.readFileSync(SCHEMA, 'utf8'));
  }
  // NO MIGRATIONS ARE REPLAYED HERE, deliberately. This used to walk
  // _manifest.json and apply all 53 in order, swallowing every error as
  // "already applied, which is the normal case". That was wrong twice over
  // and it silently corrupted the database this suite shares with the
  // node:test suite.
  //
  // WHAT WENT WRONG. node-pg sends a multi-statement file as ONE simple
  // query, so the whole file runs in an implicit transaction: a failure at
  // the last line rolls back the first. migration_purchase_order_payments
  // ends with a self-check asserting the count of RESTRICT foreign keys to
  // users(id) is 50, which is true when it is applied in its proper place
  // but false afterwards, once later migrations have added more (52 here).
  // So on replay that file always threw and always rolled back - including
  // its widening of payments.invoice_type to admit 'purchase_order'.
  // migration_payments_reference, which is genuinely idempotent, had
  // already re-added the NARROW three-value constraint earlier in the same
  // walk and kept it. The swallowed error hid all of it.
  //
  // The damage landed on a different suite: every run of these specs left
  // the scratch database unable to store a purchase-order payment, and the
  // next `npm run test:full` failed eleven cheque-calendar tests
  // (CC1-CC11) on a constraint violation with no apparent cause.
  //
  // WHY NOTHING REPLACES IT. db/schema/schema.sql, applied above, already
  // IS the current schema - every migration is folded into it, including
  // the four-value constraint. A fresh database therefore needs no
  // migrations, and an existing one is whatever the node:test suite has
  // been using successfully. Replaying over either can only subtract.
  // A spec that needs something the database lacks should say so plainly,
  // as tests/cheque-calendar-api.test.js and tests/bank-accounts-api.test.js
  // already do, rather than have this quietly rewrite the schema.

  // A clean slate. Safe only because requireScratchDatabase() has already
  // refused anything that looks like a hosted database.
  await db.query('TRUNCATE users CASCADE');

  const mkUser = async (email, businessName, gstin) => {
    const { rows } = await db.query(
      'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id',
      [email, 'e2e-not-a-real-hash']);
    const id = rows[0].id;
    await db.query(
      `INSERT INTO profiles (id, name, business_name, gstin, state, district, address)
       VALUES ($1, $2, $3, $4, 'Tamil Nadu', 'Coimbatore', '14, Avinashi Road')`,
      [id, businessName, businessName, gstin]);
    return id;
  };

  // EVERY GSTIN BELOW CARRIES A CORRECT CHECK DIGIT, and must keep doing so.
  // validateGstin() in client/js/utilities/utils.js runs the real mod-36
  // algorithm over the first 14 characters, and the voucher screen refuses to
  // enable Save while a party GSTIN fails it. The original seed used
  // placeholder values (…A1Z5, …M1ZR, …K1ZT) whose check digits were simply
  // wrong, so no voucher could be saved anywhere in this harness - the three
  // advance-receipt save specs failed on a GSTIN error that had nothing to do
  // with what they were testing. If a GSTIN here is ever changed, recompute
  // the last character; do not invent one.
  const userId = await mkUser(SEED.user.email, 'VTECH Engineering Works', '33AAGCV4521K1ZB');
  const otherId = await mkUser(SEED.other.email, 'Other Traders', '33AACCO1234M1ZM');

  const mkQuote = async (owner, q, status) => {
    const { rows } = await db.query(
      `INSERT INTO proforma_invoices
         (user_id, document_number, document_date, customer_name, gst_number, phone,
          address, state, district, supply_type, taxable_amount, gst_percentage,
          gst_amount, cgst, sgst, total_amount, advance_amount, status)
       VALUES ($1,$2,'2026-10-20','Anand Caterers','33AAAAA0000A1Z9','9876500000',
               '5 Mill Road','Tamil Nadu','Coimbatore','intrastate',
               $3,18,$4,$5,$6,$7,$8,$9)
       RETURNING id`,
      [owner, q.number, q.taxable ?? 0, q.gst ?? 0,
       (q.gst ?? 0) / 2, (q.gst ?? 0) / 2, q.total, q.advanceTerm ?? 0, status || 'issued']);
    return rows[0].id;
  };

  const quoteId = await mkQuote(userId, SEED.quote);
  const spareId = await mkQuote(userId, SEED.spare);
  const cancelledId = await mkQuote(userId, SEED.cancelledQuote, 'cancelled');
  const foreignId = await mkQuote(otherId, { number: 'PI-E2E-OTHER', total: 400 });

  // The two lines the Products grid must render, out of sort_order on purpose
  // so a spec can prove the table sorts rather than trusting insert order.
  // user_id is carried on the line as well as the header: the tenant
  // migration made it NOT NULL on every child table, and seeding without
  // it failed the whole globalSetup rather than the spec that needed it.
  const line = (quote, o, owner = userId) => db.query(
    `INSERT INTO proforma_invoice_items
       (user_id, proforma_invoice_id, product_name, hsn_code, unit, quantity, rate,
        discount_percentage, gst_percentage, gst_treatment, taxable_value,
        gst_amount, cgst, sgst, total_amount, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,18,'taxable',$9,$10,$11,$12,$13,$14)`,
    [owner, quote, o.name, o.hsn, o.unit, o.qty, o.rate, o.discount,
     o.taxable, o.gst, o.gst / 2, o.gst / 2, o.total, o.sort]);

  await line(quoteId, { name: 'Mixer Grinder', hsn: '8509', unit: 'PCS', qty: 1, rate: 1200,
    discount: 5, taxable: 1200, gst: 216, total: 1416, sort: 2 });
  await line(quoteId, { name: 'Wall Bracket', hsn: '7308', unit: 'PCS', qty: 2, rate: 141.53,
    discount: 0, taxable: 283.05, gst: 50.95, total: 334, sort: 1 });

  const token = jwt.sign({ sub: userId }, process.env.JWT_SECRET, { expiresIn: '4h' });

  const port = await freePort();
  const server = await startServer(port, databaseUrl);
  const baseURL = 'http://127.0.0.1:' + port;
  process.env.E2E_BASE_URL = baseURL;

  writeState({
    baseURL, port, token, databaseUrl,
    serverPid: server.pid,
    userId, otherId,
    quoteId, spareId, cancelledId, foreignId,
    seed: SEED
  });

  // Detached from this process's lifetime on purpose: globalSetup exits, and
  // global-teardown is what stops it, by the pid recorded above.
  // The pipes this spawn opened keep handles alive that nothing reads once
  // the server is up; the child outlives globalSetup either way, and
  // global-teardown stops it by the pid above.
  if (server.stdout && server.stdout.unref) server.stdout.unref();
  if (server.stderr && server.stderr.unref) server.stderr.unref();
  server.unref();
  await db.end();

  console.log('[e2e] isolated server on ' + baseURL + ' against ' + databaseUrl.replace(/:\/\/[^@]*@/, '://***@'));
};
