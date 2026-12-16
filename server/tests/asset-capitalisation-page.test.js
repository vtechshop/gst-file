// Asset capitalisation (Phase 2) — the wiring, asserted statically.
//
// No database and no server. asset-capitalisation.test.js proves the
// behaviour against a real database; this suite pins the things that
// would quietly stop that behaviour being true — a migration edited, a
// serial status added in one file and not the other, a page changed at
// the repository root and never mirrored.
//
// Three failures this phase can produce that nothing else would catch:
//
//   THE WIDENED CHECK   IN_USE has to exist in BOTH schema.sql and the
//                       migration, and in the client's status maps. A
//                       status the database accepts and the page cannot
//                       name shows as a blank badge; one the page names
//                       and the database refuses fails at the save.
//   THE HELD LIST       reconcileSerials counts the units a product is
//                       holding against its quantity balance. A
//                       capitalised unit has LEFT the balance, so IN_USE
//                       must never join that list — if it does, every
//                       capitalisation is reported as a discrepancy.
//   THE ROLLBACK        dropping the widened CHECK while a unit is still
//                       IN_USE would fail on the constraint and leave the
//                       rollback half-applied, so the refusal has to come
//                       BEFORE the first destructive statement.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

const SCHEMA = rd('server', 'db', 'schema', 'schema.sql');
const MIG = rd('server', 'db', 'migrations', 'migration_asset_capitalisation.sql');
const ROLLBACK = rd('server', 'db', 'migrations', 'rollback',
  'migration_asset_capitalisation_rollback.sql');
const MANIFEST = JSON.parse(rd('server', 'db', 'migrations', '_manifest.json'));
const ROUTER = rd('server', 'src', 'routes', 'assets.js');
const PURCHASES = rd('server', 'src', 'routes', 'purchases.js');
const STOCK_ROUTER = rd('server', 'src', 'routes', 'stock.js');
const SERIALS_SVC = rd('server', 'src', 'services', 'stock-serials.js');
const CAP_SVC = rd('server', 'src', 'services', 'asset-capitalisation.js');

const LIST_PAGE = rd('assets.html');
const DETAIL_PAGE = rd('asset.html');
const LIST_JS = rd('client', 'js', 'pages', 'assets.js');
const DETAIL_JS = rd('client', 'js', 'pages', 'asset-detail.js');
const SERIALS_JS = rd('client', 'js', 'pages', 'stock-serials.js');
const PURCH_LIST_JS = rd('client', 'js', 'pages', 'purchase-list.js');
const STOCK_SUMMARY_JS = rd('client', 'js', 'pages', 'stock-summary.js');

// The seven columns Phase 2 adds to assets, and the four CHECKs that
// police them.
const CAP_COLUMNS = ['capitalised_from', 'capitalised_at', 'capitalised_by',
  'purchase_line_key', 'stock_movement_id', 'purchase_taxable_value',
  'purchase_gst_percentage', 'purchase_gst_amount', 'itc_treatment',
  'itc_claimed_period', 'intended_use', 'itc_note'];
const CAP_CHECKS = ['assets_capitalised_from_values', 'assets_intended_use_values',
  'assets_itc_period_shape', 'assets_purchase_tax_nonneg'];
const CAP_INDEXES = ['uq_assets_serial', 'uq_assets_purchase_line', 'idx_assets_capitalised'];

// ── The migration ────────────────────────────────────────────────────

test('AC-P1 the migration only adds, and leaves its own transaction alone', () => {
  // Every column is added conditionally, so re-running the migration on a
  // database that already has it is a no-op rather than an error.
  for (const col of CAP_COLUMNS) {
    assert.match(MIG, new RegExp('ADD COLUMN IF NOT EXISTS ' + col + '\\b'),
      col + ' must be added with IF NOT EXISTS');
  }
  // Nothing is dropped, renamed or emptied. A migration that can lose a
  // column is a migration that can lose data.
  for (const verb of ['DROP TABLE', 'DROP COLUMN', 'TRUNCATE', 'DELETE FROM', 'RENAME']) {
    assert.equal(new RegExp(verb, 'i').test(MIG), false,
      'the migration must never ' + verb);
  }
  // The runner wraps every migration in a transaction unless the file
  // declares otherwise, so the file must not open one of its own.
  assert.equal(/^\s*BEGIN\s*;/mi.test(MIG), false,
    'the runner owns the transaction; the file must not BEGIN one');
  assert.equal(/^\s*COMMIT\s*;/mi.test(MIG), false, 'nor COMMIT one');
});

test('AC-P2 the migration is registered in the manifest, last', () => {
  // _manifest.json is { _comment: [...], order: [...] } - the order is the
  // file's whole point, so it is read by name rather than guessed at.
  const flat = MANIFEST.order;
  assert.ok(Array.isArray(flat), '_manifest.json must carry an "order" array');
  assert.ok(flat.includes('migration_asset_capitalisation.sql'),
    'an unregistered migration never runs');
  assert.equal(flat[flat.length - 1], 'migration_asset_capitalisation.sql',
    'it must be last: it depends on the Phase 1 assets table');
});

test('AC-P3 IN_USE is in the serial CHECK in BOTH files, and nowhere disagrees', () => {
  // The database is the only thing that can refuse a bad status, so it has
  // to accept IN_USE in the baseline AND be widened by the migration. A
  // baseline missing it would make a fresh database refuse what production
  // accepts.
  // Whitespace-tolerant: the migration wraps the list over two lines and
  // schema.sql keeps it on one. What matters is the seven values and
  // their order, not where the line breaks fall.
  const SEVEN = /'AVAILABLE',\s*'SOLD',\s*'RETURNED',\s*'RETURNED_TO_SUPPLIER',\s*'DAMAGED',\s*'SCRAPPED',\s*'IN_USE'/;
  assert.match(SCHEMA, SEVEN, 'schema.sql must declare all seven statuses inline');
  assert.match(MIG, SEVEN, 'the migration must widen the CHECK to the same seven');
  assert.match(MIG, /stock_serials_status_check/,
    'and must do it by replacing that named constraint');
  // The service's list is what the API validates against, so it has to
  // hold exactly the same seven.
  assert.match(SERIALS_SVC,
    /SERIAL_STATUSES\s*=\s*\[[^\]]*'IN_USE'[^\]]*\]/,
    'IN_USE must be a known status in the service');
});

test('AC-P4 the four CHECKs and three indexes are in both files', () => {
  for (const c of CAP_CHECKS) {
    assert.ok(MIG.includes(c), 'the migration must add ' + c);
    assert.ok(SCHEMA.includes(c), 'schema.sql must declare ' + c + ' inline');
  }
  for (const i of CAP_INDEXES) {
    assert.ok(MIG.includes(i), 'the migration must create ' + i);
    assert.ok(SCHEMA.includes(i), 'schema.sql must declare ' + i);
  }
  // The two unique ones MUST be partial. uq_assets_serial over every row
  // would let only one asset in the whole register have a NULL serial;
  // uq_assets_purchase_line the same for an asset typed in by hand.
  for (const i of ['uq_assets_serial', 'uq_assets_purchase_line']) {
    for (const [label, src] of [['the migration', MIG], ['schema.sql', SCHEMA]]) {
      const line = src.split('\n').find(l => l.includes(i) && /CREATE/i.test(l));
      const stmt = src.slice(src.indexOf(line)).split(';')[0];
      assert.match(stmt, /UNIQUE/i, i + ' must be unique in ' + label);
      assert.match(stmt, /WHERE[\s\S]*IS NOT NULL/i,
        i + ' must be PARTIAL in ' + label + ', or one NULL row would exhaust it');
    }
  }
});

test('AC-P5 the ITC vocabulary CHECK is deliberately absent, and says why', () => {
  // Held back on purpose: the list of treatments is a tax question the CA
  // has not settled, and a CHECK on an applied migration cannot be edited
  // without tripping the checksum guard. The API validates it instead.
  assert.equal(/assets_itc_treatment_values/.test(MIG), false,
    'the ITC vocabulary must NOT be constrained yet');
  assert.match(MIG, /assets_itc_treatment_values/.test(MIG) ? /./ : /itc_treatment/,
    'the column still has to exist');
  assert.match(MIG, /checksum/i,
    'the migration header must record WHY the constraint is held back');
  assert.match(ROUTER, /ITC_TREATMENTS\s*=\s*\[/,
    'and the router must carry the vocabulary instead');
});

test('AC-P6 the rollback refuses BEFORE it destroys anything', () => {
  // Order is the whole point. The refusal has to be raised before the
  // first DROP, or a rollback run while a unit is IN_USE fails partway
  // through and leaves the schema in neither state.
  const refusal = ROLLBACK.search(/RAISE EXCEPTION/);
  assert.ok(refusal > -1, 'the rollback must refuse when a unit is still in use');
  const firstDestructive = Math.min(...['DROP INDEX', 'DROP CONSTRAINT', 'DROP COLUMN']
    .map(v => { const i = ROLLBACK.search(new RegExp(v, 'i')); return i === -1 ? Infinity : i; }));
  assert.ok(firstDestructive > refusal,
    'the refusal must come before the first destructive statement');
  assert.match(ROLLBACK, /IN_USE/, 'and it must be the IN_USE units it checks for');
  // Dropping the widened CHECK is the LAST thing, because every IN_USE row
  // has to be gone before the narrower constraint can hold.
  assert.ok(ROLLBACK.lastIndexOf('stock_serials_status_check') > firstDestructive,
    'the serial CHECK is narrowed last');
});

// ── The serial lifecycle ─────────────────────────────────────────────

test('AC-P7 IN_USE is reachable only from AVAILABLE, and returns only to it', () => {
  const block = SERIALS_SVC.slice(SERIALS_SVC.indexOf('SERIAL_TRANSITIONS'));
  const table = block.slice(0, block.indexOf('};') + 2);
  assert.match(table, /AVAILABLE:\s*\[[^\]]*'IN_USE'/,
    'a unit on the shelf may be capitalised');
  assert.match(table, /IN_USE:\s*\['AVAILABLE'\]/,
    'and comes back only to the shelf - never straight to SOLD or SCRAPPED');
  // No other state may reach it. A SOLD unit cannot be capitalised; it is
  // the customer's.
  for (const from of ['SOLD', 'RETURNED_TO_SUPPLIER', 'SCRAPPED']) {
    const row = table.split('\n').find(l => new RegExp('^\\s*' + from + ':').test(l));
    if (row) {
      assert.equal(/IN_USE/.test(row), false, from + ' must not reach IN_USE');
    }
  }
});

test('AC-P8 a capitalised unit is NOT counted as stock being held', () => {
  // reconcileSerials compares the units a product holds against its
  // quantity balance. A capitalised unit has already left the balance, so
  // counting it would report every capitalisation as a discrepancy.
  const held = SERIALS_SVC.match(/'AVAILABLE','RETURNED','DAMAGED'/g);
  assert.ok(held && held.length >= 1,
    'the held list must still be AVAILABLE, RETURNED, DAMAGED');
  // Read off the STATUS LIST itself, not off the function text: the
  // function names IN_USE in a comment, which is the comment forbidding
  // it, and a search over the whole body would fail on the warning
  // against the very thing it is warning about.
  // Anchored on the DECLARATION, not the first mention of the name: the
  // name appears in a comment 240 lines earlier, and slicing from there
  // would read some other function's body.
  const start = SERIALS_SVC.indexOf('async function reconcileSerials');
  assert.ok(start > -1, 'reconcileSerials must still exist');
  const recon = SERIALS_SVC.slice(start);
  const body = recon.slice(0, recon.indexOf('\n}'));
  const heldClause = body.match(/s\.status IN \(([^)]*)\)/);
  assert.ok(heldClause, 'reconcileSerials must still filter the units it counts by status');
  assert.equal(/IN_USE/.test(heldClause[1]), false,
    'reconcileSerials must never count an IN_USE unit as stock on hand');
  // And the warning has to stay with it, because this is the one place
  // someone "fixing" a reconciliation report would reach for.
  assert.match(body, /IN_USE MUST NEVER BE ADDED HERE/,
    'the prohibition must be written where the next person will read it');
});

test('AC-P9 the service, not the router, is what moves stock and serials', () => {
  // The router may not reach past the stock engine with SQL of its own:
  // the engine owns the locking order, the balance rows and the ledger,
  // and a second writer is how two ledgers start disagreeing.
  for (const table of ['stock_movements', 'stock_balances', 'stock_serials']) {
    for (const verb of ['INSERT INTO', 'UPDATE', 'DELETE FROM']) {
      assert.equal(new RegExp(verb + '\\s+' + table + '\\b').test(ROUTER), false,
        'routes/assets.js must never ' + verb + ' ' + table);
    }
  }
  assert.match(ROUTER, /capitaliseSerials/, 'it must capitalise through the service');
  assert.match(ROUTER, /applyStockDelta/, 'and move quantity through the stock engine');
});

test('AC-P10 capitalising never writes to a purchase, a bill or the books', () => {
  // The whole premise of Phase 2: a purchase is the SOURCE of an asset and
  // is left exactly as it was. Nothing here posts to accounting either.
  for (const table of ['purchases', 'purchase_items', 'expenses', 'payments',
    'b2b_invoices', 'b2c_invoices', 'invoice_items']) {
    for (const verb of ['INSERT INTO', 'UPDATE', 'DELETE FROM']) {
      assert.equal(new RegExp(verb + '\\s+' + table + '\\b').test(ROUTER), false,
        'routes/assets.js must never ' + verb + ' ' + table);
    }
  }
});

test('AC-P11 a purchase edit re-points its capitalised lines instead of orphaning them', () => {
  // Saving a purchase DELETEs and re-inserts every line, and
  // assets.purchase_item_id is ON DELETE SET NULL - so without this call
  // an ordinary edit cuts every capitalised asset loose from its line.
  assert.match(PURCHASES, /repointCapitalisedLines/,
    'purchases.js must re-point capitalised lines after re-inserting them');
  assert.match(CAP_SVC, /function repointCapitalisedLines/,
    'and the service must provide it');
  // The stable identity is the line KEY, not the row id.
  assert.match(CAP_SVC, /purchase_line_key/,
    'the match must be on purchase_line_key, which survives the re-insert');
});

// ── The pages ────────────────────────────────────────────────────────

test('AC-P12 every client status map names IN_USE', () => {
  // A status the database accepts and a page cannot name draws a blank
  // badge and an empty action list, which reads as a bug in the data.
  assert.match(SERIALS_JS, /IN_USE:\s*\{[^}]*text:/,
    'the serials page must label IN_USE');
  assert.match(SERIALS_JS, /IN_USE:\s*\[\]/,
    'and offer no status button for it - it comes back by reversing the asset');
  // The transfer guard must exclude it: a capitalised unit is out of the
  // balance, so moving it would move a quantity that is not there.
  const move = SERIALS_JS.split('\n').find(l => /canMove\s*=/.test(l));
  assert.ok(move, 'the serials page must still gate Move');
  assert.equal(/IN_USE/.test(move), false, 'and must not offer Move for a capitalised unit');
});

test('AC-P13 a capitalised unit links to the asset it became', () => {
  // "In use" on its own is a dead end. The join that supplies the number
  // is safe because uq_assets_serial is unique on serial_id.
  assert.match(STOCK_ROUTER, /LEFT JOIN assets a ON a\.serial_id = s\.id AND a\.user_id = s\.user_id/,
    'the serials read must join the asset, scoped on the owner too');
  assert.match(STOCK_ROUTER, /a\.asset_number/, 'and return its number');
  assert.match(SERIALS_JS, /asset\.html\?id=/, 'and the page must link to it');
});

test('AC-P14 the detail page shows the provenance and offers the reversal', () => {
  for (const id of ['adSourceCard', 'adfCapFrom', 'adfSourceBill', 'adfTaxable',
    'adfGst', 'adfItc', 'adReverseWrap']) {
    assert.ok(DETAIL_PAGE.includes('id="' + id + '"'), 'asset.html must carry #' + id);
  }
  // Hidden by default: a hand-typed asset has no source, and a card full
  // of dashes invites the reader to think the link exists and is empty.
  assert.match(DETAIL_PAGE, /class="card mb-20 d-none" id="adSourceCard"/,
    'the Source card must start hidden');
  assert.match(DETAIL_JS, /if \(!a\.capitalised_from\)/,
    'and be revealed only for a capitalised asset');
  // Reversal is the DELETE permission, because that is what it does.
  assert.match(DETAIL_JS, /canAccess\('assets', 'delete'\)/,
    'reversal must be gated on delete, not edit');
  assert.match(DETAIL_JS, /method: 'DELETE'/,
    'and must use the one endpoint that already does the whole job');
  // It must not invent its own reversal. One transaction, on the server.
  assert.equal(/applyStockDelta|stock_movements/.test(DETAIL_JS), false,
    'the page must not try to move stock itself');
});

test('AC-P15 the figures shown are the ones stored, never recomputed', () => {
  // purchase_taxable_value, the GST and the cost were written once, from
  // the line as it then stood. A bill edited afterwards must not silently
  // rewrite what an asset says it cost - which is what re-deriving them in
  // the browser would do.
  assert.match(DETAIL_JS, /a\.purchase_taxable_value/, 'the stored taxable value is shown');
  assert.match(DETAIL_JS, /a\.purchase_gst_amount/, 'and the stored GST');
  assert.match(DETAIL_JS, /not re-read from the bill/,
    'and the page must say so to the person reading it');
  // The ITC vocabulary on the page must be the vocabulary the API accepts.
  const api = ROUTER.match(/ITC_TREATMENTS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(api, 'the router must declare the vocabulary');
  for (const word of api[1].match(/'([a-z0-9_]+)'/g).map(s => s.replace(/'/g, ''))) {
    assert.ok(DETAIL_JS.includes(word), 'asset-detail.js must be able to label ' + word);
  }
});

test('AC-P16 the ways in are gated on the ASSET permission, not the host page', () => {
  // Someone who can see bills or stock is not thereby entitled to file
  // company assets, and a button that lands them on a page they will be
  // refused is worse than no button.
  assert.match(PURCH_LIST_JS, /canAccess\('assets', 'create'\)/,
    'the Purchase List Capitalise button must be gated on assets:create');
  assert.match(PURCH_LIST_JS, /assets\.html\?capitalise=/,
    'and must LINK to the one capitalisation form, not clone it');
  assert.match(STOCK_SUMMARY_JS, /canAccess\('assets', 'create'\)/,
    'Stock Summary Issue for company use must be gated the same way');
  // A typed URL is not a permission: the register re-checks on arrival.
  assert.match(LIST_JS, /params\.get\('capitalise'\)[\s\S]{0,120}asMay\('create'\)/,
    'assets.js must re-check the permission when it honours ?capitalise=');
  // Neither host page may contain a second copy of the form.
  for (const [label, src] of [['purchase-list.js', PURCH_LIST_JS],
    ['stock-summary.js', STOCK_SUMMARY_JS]]) {
    assert.equal(/capitalise\/purchase-line|capitalise\/stock/.test(src), false,
      label + ' must not call the capitalisation API itself');
  }
});

test('AC-P17 the ITC review exports what is listed, and only what was capitalised', () => {
  assert.ok(LIST_PAGE.includes('id="asItc"'), 'the register must offer an ITC filter');
  assert.match(LIST_JS, /\['asItc', 'itc'\]/, 'and send it as a query parameter');
  assert.match(ROUTER, /Unknown ITC filter/,
    'the server must refuse a treatment it never writes');
  assert.match(LIST_JS, /asRows \|\| \[\]\)\.filter\(r => r\.capitalised_from\)/,
    'the export must leave out assets that were never capitalised');
  // A CSV cell that starts with = is a formula in every spreadsheet. A
  // vendor name is not code.
  assert.match(LIST_JS, /\^\[=\+\\-@/,
    'the export must neutralise formula injection in a cell');
  assert.match(LIST_JS, /\\uFEFF/, 'and lead with a BOM so Excel reads UTF-8');
});

test('AC-P18 every changed page is mirrored byte-for-byte and re-keyed', () => {
  // server/public is what Hostinger actually serves. A page edited at the
  // root and not mirrored works locally and not in production; a changed
  // script that keeps its ?v= is served stale to everyone who has
  // visited before.
  const files = ['assets.html', 'asset.html', 'stock-serials.html', 'stock.html',
    'purchase-list.html',
    'client/js/pages/assets.js', 'client/js/pages/asset-detail.js',
    'client/js/pages/stock-serials.js', 'client/js/pages/stock-summary.js',
    'client/js/pages/purchase-list.js'];
  for (const f of files) {
    const a = fs.readFileSync(path.join(ROOT, ...f.split('/')));
    const b = fs.readFileSync(path.join(ROOT, 'server', 'public', ...f.split('/')));
    assert.ok(a.equals(b), f + ' is not byte-identical to its mirror');
  }
  // Each page's own script, re-keyed for this phase.
  const keys = [
    [LIST_PAGE, 'assets.js', 3],
    [DETAIL_PAGE, 'asset-detail.js', 3],
    [rd('stock-serials.html'), 'stock-serials.js', 3],
    [rd('stock.html'), 'stock-summary.js', 3],
    [rd('purchase-list.html'), 'purchase-list.js', 35]
  ];
  for (const [page, script, atLeast] of keys) {
    const m = page.match(new RegExp(script.replace('.', '\\.') + '\\?v=(\\d+)'));
    assert.ok(m, script + ' must be loaded with a ?v= cache key');
    assert.ok(Number(m[1]) >= atLeast,
      script + ' must be re-keyed to at least ?v=' + atLeast + ' (found ' + m[1] + ')');
  }
});

test('AC-P19 Phase 2 promises nothing that belongs to a later phase', () => {
  // Depreciation (3), maintenance (4), warranty (5), staff (6), disposal
  // (7). Each arrives with the record that justifies it, and until then
  // the pages must not imply they exist.
  //
  // Judged over the whole page rather than line by line, because a
  // sentence wraps and the words that DEFER a feature land wherever the
  // wrap puts them: "Depreciation, maintenance / history and disposal
  // arrive in later phases" is the opposite of a promise, and any
  // line-window test would either miss it or chase the wrap. So each
  // occurrence of a later-phase word has to be followed, close by, with
  // the words that put it off.
  const DEFERS = /later phase|own phase|in Phase \d|Phase \d|not posted|computed in|Coming Soon/i;
  for (const [label, page] of [['assets.html', LIST_PAGE], ['asset.html', DETAIL_PAGE]]) {
    // Comments and the disposed status option are not promises to a
    // reader: one is not rendered, the other is a filter value a register
    // holding a disposed asset must still offer.
    const text = page
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<option[^>]*value="disposed"[^>]*>[^<]*<\/option>/g, ' ');
    for (const word of ['depreciat', 'amc', 'dispos']) {
      const re = new RegExp(word, 'gi');
      let m;
      while ((m = re.exec(text)) !== null) {
        const after = text.slice(m.index, m.index + 220);
        assert.ok(DEFERS.test(after),
          label + ' names "' + m[0] + '" without putting it off: '
            + after.replace(/\s+/g, ' ').slice(0, 120));
      }
    }
  }
});
