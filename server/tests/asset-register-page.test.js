// Asset Register — the wiring, asserted statically.
//
// No database and no server. These are the invariants that would make the
// behaviour tested in asset-register.test.js stop being true if someone
// later edited the schema, the permission registry, the numbering registry
// or a page and missed a step.
//
// The two that matter most and fail most quietly:
//
//   THE MIRROR          server/public is what Hostinger actually serves. A
//                       page edited at the repository root and not mirrored
//                       is a page that works locally and not in production.
//   THE CACHE KEY       every asset is cached by its ?v= and only that, so a
//                       changed shared file that keeps its key is served
//                       stale to everyone who has visited before.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

const SCHEMA = rd('server', 'db', 'schema', 'schema.sql');
const MIG = rd('server', 'db', 'migrations', 'migration_asset_register.sql');
const ROLLBACK = rd('server', 'db', 'migrations', 'rollback', 'migration_asset_register_rollback.sql');
const DOCS = rd('server', 'src', 'routes', 'documents.js');
const GENERIC = rd('server', 'src', 'routes', 'generic.js');
const APP = rd('server', 'src', 'app.js');
const ROUTER = rd('server', 'src', 'routes', 'assets.js');
const STOCK = rd('server', 'src', 'routes', 'stock.js');
const LIST_PAGE = rd('assets.html');
const DETAIL_PAGE = rd('asset.html');
const LIST_JS = rd('client', 'js', 'pages', 'assets.js');
const DETAIL_JS = rd('client', 'js', 'pages', 'asset-detail.js');

const {
  ACCESS_MODULES, ACCESS_PAGE_MODULE, ACCESS_GRANTABLE,
  accessModuleForApiPath, accessReadExceptionModule, ACCESS_DOCUMENT_TYPE_MODULE
} = require('../../shared/access-modules');

// Every page that carries the application's sidebar, root and mirror alike.
function sidebarPages(dir) {
  const base = path.join(ROOT, dir);
  return fs.readdirSync(base)
    .filter(f => f.endsWith('.html'))
    .filter(f => rd(dir, f).includes('class="sidebar-menu"'));
}

// ══ The schema ══════════════════════════════════════════════════════
test('ASP1 both tables are declared in schema.sql, categories before assets', () => {
  const cat = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS asset_categories (');
  const ast = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS assets (');
  assert.ok(cat > 0, 'asset_categories is declared');
  assert.ok(ast > 0, 'assets is declared');
  assert.ok(ast > cat, 'assets points at asset_categories, so it must follow it');
  // Every other table it references must also precede it, or a fresh
  // database built from this file fails at the foreign key.
  for (const t of ['users', 'vendors', 'purchases', 'purchase_items', 'products',
    'stock_locations', 'stock_serials']) {
    const at = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS ' + t + ' (');
    assert.ok(at > 0 && at < ast, t + ' must be declared before assets');
  }
});

test('ASP2 ownership is RESTRICT and authorship is SET NULL, in both files', () => {
  for (const [label, sql] of [['schema.sql', SCHEMA], ['the migration', MIG]]) {
    for (const table of ['asset_categories', 'assets']) {
      const at = sql.indexOf('CREATE TABLE IF NOT EXISTS ' + table + ' (');
      const block = sql.slice(at, sql.indexOf('\n);', at));
      assert.match(block, /user_id UUID REFERENCES users\(id\) ON DELETE RESTRICT NOT NULL/,
        label + ': ' + table + '.user_id must be RESTRICT and NOT NULL');
      assert.match(block, /created_by UUID REFERENCES users\(id\) ON DELETE SET NULL/,
        label + ': ' + table + '.created_by is attribution, so SET NULL');
      assert.equal(/user_id[^\n]*ON DELETE CASCADE/.test(block), false,
        label + ': ownership must never cascade from users');
    }
  }
});

test('ASP3 the location link is RESTRICT, which is what the delete guard relies on', () => {
  for (const [label, sql] of [['schema.sql', SCHEMA], ['the migration', MIG]]) {
    assert.match(sql, /location_id UUID REFERENCES stock_locations\(id\) ON DELETE RESTRICT/,
      label + ': assets.location_id must be RESTRICT (decision D6)');
  }
  // There is no parallel asset-location master (audit section 3.4).
  assert.equal(/CREATE TABLE[^\n]*asset_locations/.test(SCHEMA), false,
    'locations are stock_locations, never a second master');
});

test('ASP4 the Phase 2 and Phase 6 columns are declared but carry no premature FK', () => {
  const at = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS assets (');
  const block = SCHEMA.slice(at, SCHEMA.indexOf('\n);', at));
  // Declared ahead of use, so those phases are logic changes rather than
  // migrations against a table that by then holds live data (decision D5).
  for (const [col, target] of [
    ['purchase_id', 'purchases'], ['purchase_item_id', 'purchase_items'],
    ['product_id', 'products'], ['serial_id', 'stock_serials']]) {
    assert.ok(block.includes(col + ' UUID REFERENCES ' + target + '(id) ON DELETE SET NULL'),
      col + ' must be declared, pointing at ' + target + ', SET NULL');
  }
  // The Staff master does not exist until Phase 6, so this one must NOT
  // have a foreign key yet - there is nothing for it to point at.
  assert.match(block, /assigned_employee_id UUID,/,
    'assigned_employee_id is a bare UUID until Phase 6 creates employees');
  assert.equal(/assigned_employee_id UUID REFERENCES/.test(block), false,
    'it cannot reference a table that does not exist');
});

test('ASP5 the status CHECK holds all five states, and the API narrows it', () => {
  for (const [label, sql] of [['schema.sql', SCHEMA], ['the migration', MIG]]) {
    assert.match(sql, /CONSTRAINT assets_status_values\s*\n?\s*CHECK \(status IN \('active','idle','under_repair','transferred','disposed'\)\)/,
      label + ': all five states, so no later phase alters this constraint');
  }
  // And Phase 1 only lets two of them be set.
  assert.match(ROUTER, /const PHASE1_STATUSES = \['active', 'idle'\];/);
  for (const s of ['under_repair', 'transferred', 'disposed']) {
    assert.ok(ROUTER.includes(s + ':'), s + ' must name the phase that owns it');
  }
});

test('ASP6 the money and date rules are in the database, not only in the form', () => {
  for (const [label, sql] of [['schema.sql', SCHEMA], ['the migration', MIG]]) {
    assert.match(sql, /CONSTRAINT assets_purchase_cost_nonneg/, label);
    assert.match(sql, /CONSTRAINT assets_in_service_after_purchase/, label);
    assert.match(sql, /CONSTRAINT asset_categories_rate_range/, label);
  }
});

test('ASP7 the indexes are declared in both files, and the partials are partial', () => {
  const wanted = [
    'idx_asset_categories_user', 'uq_asset_categories_name',
    'idx_assets_user', 'idx_assets_user_status', 'idx_assets_user_category',
    'idx_assets_location', 'idx_assets_purchase', 'uq_assets_number', 'uq_assets_tag'
  ];
  for (const [label, sql] of [['schema.sql', SCHEMA], ['the migration', MIG]]) {
    for (const idx of wanted) assert.ok(sql.includes(idx), label + ' must declare ' + idx);
    // A tag is optional and most assets carry none, so the uniqueness rule
    // must not treat "no tag" as a value two assets can collide on.
    assert.match(sql, /uq_assets_tag[\s\S]{0,160}WHERE asset_tag IS NOT NULL/, label);
    assert.match(sql, /idx_assets_location[\s\S]{0,120}WHERE location_id IS NOT NULL/, label);
    assert.match(sql, /idx_assets_purchase[\s\S]{0,120}WHERE purchase_id IS NOT NULL/, label);
  }
});

test('ASP8 the migration is additive, registered, and leaves its own transaction alone', () => {
  // The runner wraps each migration, so a file that opens its own would
  // close the runner's and commit its applied-record separately.
  assert.equal(/^\s*BEGIN\s*;/mi.test(MIG), false, 'no BEGIN');
  assert.equal(/\bCOMMIT\s*;/i.test(MIG), false, 'no COMMIT');
  // Additive: it must not touch a row or an existing table anywhere.
  for (const kw of [/\bINSERT\s+INTO\b/i, /\bUPDATE\s+\w+\s+SET\b/i, /\bDELETE\s+FROM\b/i,
    /\bTRUNCATE\b/i, /\bALTER\s+TABLE\b/i, /\bDROP\s+TABLE\b/i]) {
    assert.equal(kw.test(MIG), false, 'the migration must not execute ' + kw);
  }
  const manifest = JSON.parse(rd('server', 'db', 'migrations', '_manifest.json'));
  assert.ok(manifest.order.includes('migration_asset_register.sql'),
    'listed in the manifest, or the runner would skip it forever');
  assert.equal(manifest.order.filter(f => /rollback/.test(f)).length, 0,
    'the rollback must never be picked up by the runner');
  // The rollback drops the register before the categories it references.
  assert.ok(ROLLBACK.indexOf('DROP TABLE IF EXISTS assets')
    < ROLLBACK.indexOf('DROP TABLE IF EXISTS asset_categories'),
    'assets references asset_categories, so it is dropped first');
});

// ══ Numbering ═══════════════════════════════════════════════════════
test('ASP9 the asset book is registered, numbers AST-#####, and is not a GST document', () => {
  assert.match(DOCS, /asset:\s*\{ table: 'assets', series: 'asset', numberCol: 'asset_number' \}/,
    'DOCUMENT_TABLES must name the table and its own number column');
  assert.match(DOCS, /asset:\s*'AST-#####'/, 'and its default format');
  // Without this entry no permission could allow numbering an asset. Test
  // N1 in employee-hardening.test.js asserts the map both ways.
  assert.equal(ACCESS_DOCUMENT_TYPE_MODULE.asset, 'assets');
  // An asset is issued to nobody and reports in no return, so it must NOT
  // be in the GST document registry - that would put a machine in the
  // Document Register alongside the documents this business really issues.
  const UTILS = rd('client', 'js', 'utilities', 'utils.js');
  const registry = UTILS.slice(UTILS.indexOf('const GST_DOCUMENT_TYPES = ['));
  assert.equal(/key:\s*'asset'/.test(registry), false,
    'an asset is not a GST document');
});

test('ASP10 the number is drawn in the same transaction as the insert', () => {
  const create = ROUTER.slice(ROUTER.indexOf("router.post('/'"), ROUTER.indexOf("router.get('/search'"));
  assert.ok(create.includes("await client.query('BEGIN')"), 'the create opens a transaction');
  assert.ok(create.includes('reserveDocumentNumberOn(client,'),
    'the number is reserved ON THE CLIENT, so it rolls back with a failed insert');
  assert.ok(create.includes('writeAudit(client,'), 'and so does the audit entry');
  assert.ok(create.indexOf('reserveDocumentNumberOn') < create.indexOf('INSERT INTO assets'),
    'the number is drawn before the row that carries it');
  // A number sent by a caller is refused, never honoured.
  assert.match(ROUTER, /for \(const k of \['asset_number', 'document_series', 'user_id', 'created_by', 'id'\]\)/);
});

// ══ Permissions and tenancy ═════════════════════════════════════════
test('ASP11 the module is registered, grantable, and owns both pages', () => {
  const m = ACCESS_MODULES.find(x => x.key === 'assets');
  assert.ok(m, 'the assets module exists');
  assert.deepEqual(m.pages, ['assets.html', 'asset.html']);
  assert.deepEqual(m.api, ['/assets']);
  assert.notEqual(m.adminOnly, true, 'the register is grantable to an employee');
  assert.ok(ACCESS_GRANTABLE.some(g => g.key === 'assets'));
  assert.equal(ACCESS_PAGE_MODULE['assets.html'], 'assets');
  assert.equal(ACCESS_PAGE_MODULE['asset.html'], 'assets');
  assert.equal(accessModuleForApiPath('/assets'), 'assets');
  assert.equal(accessModuleForApiPath('/assets/search'), 'assets');
});

test('ASP12 categories are an Admin setting, readable by anyone who can view the register', () => {
  // A category carries the Income Tax depreciation block and its rate
  // (decision D2), which is a tax setting rather than day-to-day data.
  assert.equal(accessModuleForApiPath('/asset_categories'), 'settings',
    'writing a category stays with the Admin');
  // But the register cannot build its category picker without the list, so
  // reading it is excepted - exactly the arrangement bank_accounts has.
  assert.equal(accessReadExceptionModule('GET', '/asset_categories'), 'assets');
  assert.equal(accessReadExceptionModule('HEAD', '/asset_categories'), 'assets');
  for (const m of ['POST', 'PATCH', 'PUT', 'DELETE']) {
    assert.equal(accessReadExceptionModule(m, '/asset_categories'), null,
      m + ' on a category must stay Admin-only');
  }
  // And the prefix must not be reachable through the register's own entry.
  assert.notEqual(accessModuleForApiPath('/asset_categories'), 'assets');
});

test('ASP13 every statement in the router is scoped to the company, not the person', () => {
  // req.userId is the person; req.accountOwnerId is the company. An
  // employee's asset belongs to the company, and scoping a write on
  // req.userId would file it under their own id where the Admin would
  // never see it.
  assert.match(ROUTER, /const ownerIdOf = \(req\) => req\.accountOwnerId \|\| req\.userId;/);
  // Counted over CODE, not prose: the router's header explains the
  // distinction at length and those mentions are not uses.
  const code = ROUTER.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  const uses = code.match(/req\.userId/g) || [];
  // Legitimate in exactly four places: the helper's own fallback, the
  // record-scope clause, and created_by on each of the two inserts - the
  // hand-typed asset and the capitalised one. Anywhere else would be
  // scoping business data to a person instead of to the company.
  //
  // Counted rather than pinned loosely, because the whole risk this test
  // guards is a fifth use appearing in a WHERE clause, where it would
  // hide an employee's asset from the Admin who owns it.
  assert.equal(uses.length, 4,
    'req.userId is used ' + uses.length + ' times in code; it must only record WHO acted');
  const inserts = code.match(/\[ownerId, req\.userId, documentNumber/g) || [];
  assert.equal(inserts.length, 2,
    'created_by on both inserts is the person, while ownership is the company');
  // And the capitalisation records the person a second time, as who
  // capitalised it - never as who owns it.
  assert.match(code, /capitalised_by/, 'the capitalisation names the person who did it');
  assert.match(ROUTER, /params\.push\(req\.userId\);\s*\n\s*return ` AND \$\{table\}\.created_by = \$\$\{params\.length\}`;/,
    'the own-records scope narrows by author, as the generic router does');
  // Qualified by its table, and every caller says which. The register read
  // joins stock_locations, which has a created_by of its own, so a bare
  // column name there is ambiguous - PostgreSQL rejects the whole query
  // and an employee at 'own' scope meets an error instead of their list.
  const scopeCalls = ROUTER.match(/(?<!function )scopeClause\(req, params[^)]*\)/g) || [];
  assert.ok(scopeCalls.length >= 4, 'found the scope call sites (' + scopeCalls.length + ')');
  for (const c of scopeCalls) {
    assert.match(c, /scopeClause\(req, params, '(a|assets)'\)/,
      'a scope call with no table named: ' + c);
  }
  // Every SQL statement that names the table filters on user_id.
  const statements = ROUTER.match(/(INSERT INTO|UPDATE|DELETE FROM|FROM)\s+assets\b[\s\S]{0,400}?(?=`)/g) || [];
  assert.ok(statements.length >= 4, 'found the asset statements (' + statements.length + ')');
  for (const s of statements) {
    assert.ok(/user_id/.test(s), 'an asset statement with no tenant filter:\n' + s);
  }
});

test('ASP14 the generic router serves the register read-only', () => {
  const block = GENERIC.slice(GENERIC.indexOf('  assets: {'), GENERIC.indexOf('  },', GENERIC.indexOf('  assets: {')));
  assert.match(block, /readOnly: true/,
    'every write goes through routes/assets.js, which checks what a column list cannot');
  for (const col of ['asset_number', 'status', 'purchase_id', 'assigned_employee_id']) {
    assert.ok(block.includes("'" + col + "'"), 'the read projection still offers ' + col);
  }
  // And the audit log it reads its history from is read-only too.
  const audit = GENERIC.slice(GENERIC.indexOf('  document_audit_log: {'));
  assert.match(audit.slice(0, 200), /readOnly: true/,
    'an audit trail the browser can edit is not an audit trail');
  // Mounted BEFORE the generic routes, or the read-only entry would answer
  // the writes first.
  assert.ok(APP.indexOf("app.use('/api/assets', assetRoutes)") < APP.indexOf('mountGenericRoutes(app)'),
    'the dedicated router must be mounted before the generic one');
});

// ══ The pages ═══════════════════════════════════════════════════════
test('ASP15 both pages and both scripts are byte-identical to their mirrors', () => {
  // server/public is what Hostinger serves. A page edited here and not
  // mirrored works locally and nowhere else.
  for (const f of ['assets.html', 'asset.html']) {
    assert.equal(rd(f), rd('server', 'public', f), f + ' differs from its server/public copy');
  }
  for (const f of ['assets.js', 'asset-detail.js']) {
    assert.equal(rd('client', 'js', 'pages', f),
      rd('server', 'public', 'client', 'js', 'pages', f),
      f + ' differs from its server/public copy');
  }
});

test('ASP16 every page with the sidebar offers the Asset Register exactly once', () => {
  ['.', 'server/public'].forEach((dir) => {
    const pages = sidebarPages(dir);
    assert.ok(pages.length > 30, dir + ' has only ' + pages.length + ' sidebar pages');
    for (const f of pages) {
      const html = rd(dir, f);
      // ` active` is allowed: every page in this application marks its OWN
      // sidebar entry active, so on assets.html and asset.html the link
      // reads class="menu-item active". Pinning only the inactive spelling
      // made the test demand that the two asset pages be the only ones in
      // the sidebar that never highlight where you are.
      const hits = html.match(/<a href="assets\.html" class="menu-item( active)?"/g) || [];
      assert.equal(hits.length, 1,
        dir + '/' + f + ' has ' + hits.length + ' Asset Register links, expected 1');
      // And exactly one entry is highlighted per page, on the page itself.
      const active = html.match(/class="menu-item active"/g) || [];
      assert.ok(active.length <= 1,
        dir + '/' + f + ' highlights ' + active.length + ' sidebar entries, expected at most 1');
      if (f === 'assets.html' || f === 'asset.html') {
        assert.match(html, /<a href="assets\.html" class="menu-item active"/,
          dir + '/' + f + ' must highlight the Asset Register, not another page');
      }
    }
  });
});

test('ASP17 the module map was re-served, so a browser cannot use a cached copy of it', () => {
  // An asset is cached by its ?v= and only that. The registry gained a
  // module, so every gated page has to ask for it again.
  let seen = 0;
  ['.', 'server/public'].forEach((dir) => {
    for (const f of sidebarPages(dir)) {
      const html = rd(dir, f);
      const m = /shared\/access-modules\.js\?v=(\d+)/.exec(html);
      if (!m) continue;
      seen += 1;
      assert.equal(Number(m[1]), 5, dir + '/' + f + ' must serve the module map at v=5');
    }
  });
  // 44 root pages (42 plus the register and the detail page) and their 42
  // mirrors, which do not include the two new pages until build:public
  // runs. Counted so a page that quietly stops loading the map is caught.
  assert.ok(seen >= 84, 'only ' + seen + ' pages load the module map');
});

test('ASP18 the two pages load their own scripts and gate their own buttons', () => {
  assert.match(LIST_PAGE, /client\/js\/pages\/assets\.js\?v=\d+/);
  assert.match(DETAIL_PAGE, /client\/js\/pages\/asset-detail\.js\?v=\d+/);
  assert.match(LIST_PAGE, /initAssetRegister\(\)/);
  assert.match(DETAIL_PAGE, /initAssetDetail\(\)/);
  // Write controls are hidden from someone who may only look. Presentation
  // only - the server refuses the same requests either way - but a button
  // that answers 403 is a worse product than no button.
  assert.match(LIST_JS, /canAccess\('assets', action\)/);
  for (const a of ["asMay('create')", "asMay('edit')", "asMay('delete')"]) {
    assert.ok(LIST_JS.includes(a), 'the list must gate on ' + a);
  }
  assert.match(DETAIL_JS, /canAccess\('assets', 'edit'\)/);
});

test('ASP19 there is one asset form, and the detail page does not clone it', () => {
  // Two copies of a form are two places for its fields and rules to
  // drift. The detail page sends the person back to the register instead.
  assert.match(LIST_PAGE, /id="asFormModal"/, 'the register owns the form');
  assert.equal(/id="asFormModal"/.test(DETAIL_PAGE), false,
    'the detail page must not carry a second copy of the form');
  assert.match(DETAIL_JS, /assets\.html\?edit=/, 'its Edit button routes to the one form');
  // Pinned as behaviour and not as one expression: Phase 2 reads three
  // parameters here (?edit=, ?capitalise=, ?issue=) so the search is
  // parsed once into a variable rather than chained inline. What has to
  // stay true is that the register reads ?edit= and opens the form with
  // it - not how the query string happens to be taken apart.
  assert.match(LIST_JS, /new URLSearchParams\(window\.location\.search\)/,
    'the register must read its own query string');
  assert.match(LIST_JS, /get\('edit'\)/, 'and look for ?edit=');
  assert.match(LIST_JS, /openAssetForm\(wanted\)/, 'and open the one form with it');
});

test('ASP20 Phase 1 promises nothing that belongs to a later phase', () => {
  const surface = LIST_PAGE + DETAIL_PAGE + LIST_JS + DETAIL_JS;
  // No depreciation (Phase 3), maintenance (Phase 4), capitalisation
  // (Phase 2) or staff assignment (Phase 6) control on either page. A
  // disabled control promising one would be worse than its absence.
  for (const word of ['depreciation_rate', 'book_value', 'asset_maintenance',
    'assigned_employee_id', 'capitalise']) {
    assert.equal(new RegExp('id="[^"]*' + word, 'i').test(surface), false,
      'no Phase 1 control may be named for ' + word);
  }
  // And the router refuses those columns outright rather than ignoring them.
  for (const col of ['purchase_id', 'purchase_item_id', 'product_id', 'serial_id',
    'assigned_employee_id']) {
    assert.ok(ROUTER.includes(col + ':'), ROUTER.includes(col)
      ? col + ' must be refused with its phase named' : col + ' is missing from NOT_YET');
  }
});

test('ASP21 nothing in the module writes to accounting, stock or another register', () => {
  // The register is downstream of a purchase and never feeds back into
  // one. Depreciation (Phase 3) is computed and stored, never posted.
  //
  // Phase 2 narrowed what this test is claiming, and it is worth being
  // exact about it. Capitalising DOES move stock - a quantity leaves the
  // shelf and a serialised unit becomes IN_USE - but never from here:
  // every one of those writes goes through services/stock-serials.js and
  // the stock engine, which own the locking order, the balance rows and
  // the movement ledger. What this test still forbids is this router
  // reaching past them with SQL of its own, which is how two ledgers
  // start disagreeing. The positive side - that the service is what does
  // the moving - is pinned in asset-capitalisation.test.js.
  for (const forbidden of ['payments', 'expenses', 'b2b_invoices', 'b2c_invoices',
    'invoice_items', 'stock_movements', 'stock_balances', 'stock_serials',
    'purchases', 'purchase_items', 'warranties']) {
    for (const verb of ['INSERT INTO', 'UPDATE', 'DELETE FROM']) {
      assert.equal(new RegExp(verb + '\\s+' + forbidden + '\\b').test(ROUTER), false,
        'routes/assets.js must never ' + verb + ' ' + forbidden);
    }
  }
  // The sales-side warranty register is not touched or referenced at all.
  assert.equal(/warrant/i.test(ROUTER), false,
    'an asset warranty is Phase 5 and its own table, not this one');
});

test('ASP22 the Stock Locations delete guard counts assets before it offers a delete', () => {
  // assets.location_id is RESTRICT, so the database refuses the delete
  // anyway - but it refuses after the click, with a constraint error.
  assert.match(STOCK, /FROM assets WHERE user_id = \$1 AND location_id = \$2/,
    'the delete guard must count assets');
  assert.match(STOCK, /in the Asset Register\. Move them elsewhere, or deactivate the location instead/,
    'and say so in words');
  assert.match(STOCK, /AS assets_held/, 'the list must report the count so the page can hide the button');
  // The guard reads where assets actually live.
  assert.match(STOCK, /const assetOwnerIdOf = \(req\) => req\.accountOwnerId \|\| req\.userId;/);
  const LOC_JS = rd('client', 'js', 'pages', 'stock-locations.js');
  assert.match(LOC_JS, /\+\(r\.assets_held \|\| 0\) === 0/,
    'and the page must not offer a delete the server will refuse');
});

test('ASP23 the pages read the COMPANY, through this module own endpoints', () => {
  // /auth/me returns `id` (the person) and `account_owner_id` (the company
  // they are signed in to). The two are equal for an Admin and different
  // for an employee, and a tenant-scoped read that uses the person's id
  // returns nothing at all: the router scopes to the company and then ANDs
  // the filter on. Every picker on this page was empty for every employee.
  for (const [label, src] of [['assets.js', LIST_JS], ['asset-detail.js', DETAIL_JS]]) {
    assert.match(src, /user\.account_owner_id \|\| user\.id/,
      label + ' must scope its reads on the company, falling back to the person');
    const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.equal(/\.eq\('user_id', (as|ad)UserId\)/.test(code), false,
      label + ' still filters a tenant read on the signed-in person');
    assert.equal(/= user\.id;/.test(code), false,
      label + ' still stores the person where the company belongs');
  }

  // Locations and vendors come from this module, not from the modules that
  // OWN those masters: an employee granted only the register is refused
  // /stock/locations and /vendors, and the fix for a dropdown cannot be to
  // hand over the stock ledger or every vendor's GSTIN.
  assert.match(LIST_JS, /apiFetch\('\/assets\/locations'\)/);
  assert.match(LIST_JS, /apiFetch\('\/assets\/vendors'\)/);
  assert.equal(/\/stock\/locations'\)/.test(LIST_JS), false,
    'the register must not read the Stock module to fill a picker');
  assert.equal(/from\('vendors'\)/.test(LIST_JS), false,
    'nor the Vendors module');

  // Both are READS. Nothing about who may create, edit or delete a
  // location or a vendor changed, and this router has no write path to
  // either table.
  for (const route of ['/locations', '/vendors']) {
    assert.match(ROUTER, new RegExp("router\\.get\\('" + route + "'"),
      'the register serves its own ' + route);
    for (const method of ['post', 'patch', 'put', 'delete']) {
      assert.equal(new RegExp("router\\." + method + "\\('" + route + "'").test(ROUTER), false,
        'no ' + method.toUpperCase() + ' ' + route + ' - those stay with the module that owns the master');
    }
  }
  assert.equal(/(INSERT INTO|UPDATE|DELETE FROM)\s+(stock_locations|vendors)\b/i.test(ROUTER), false,
    'the asset router must never write to the stock or vendor masters');

  // Both scoped on the company, like every other statement here.
  const locSql = ROUTER.slice(ROUTER.indexOf("router.get('/locations'"), ROUTER.indexOf("router.get('/vendors'"));
  const venSql = ROUTER.slice(ROUTER.indexOf("router.get('/vendors'"), ROUTER.indexOf("router.get('/search'"));
  for (const [label, block] of [['/locations', locSql], ['/vendors', venSql]]) {
    assert.match(block, /WHERE user_id = \$1/, label + ' must filter on the owner');
    assert.match(block, /ownerIdOf\(req\)/, label + ' must bind the COMPANY id');
  }
  // The location read must not hand a stock figure to someone who cannot
  // see the stock module.
  assert.equal(/quantity|products_held|balance/i.test(locSql), false,
    'the location picker read must carry no stock figures');

  // A category is a lookup an Admin maintains, so it is not author-scoped:
  // at the default 'own' record scope every category was created by the
  // Admin and the picker would be empty for exactly the employees meant to
  // file assets. Same reasoning as bank_accounts.
  assert.match(GENERIC, /UNAUTHORED_TABLES = new Set\(\['profiles', 'bank_accounts', 'asset_categories'\]\)/,
    'asset_categories must not be author-scoped');
});
