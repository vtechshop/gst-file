// Category-wise totals, checked where it can be checked without a database:
// the shape of the SQL, the page's markup, the cache keys, and -- the rule
// this file exists for most -- where the section is allowed to sit in
// reports.js.
//
// Each rule below is a real defect if it regresses: a category total short
// by the freight on every document that carried any, a purchase payment
// counted against an invoice of the same id, a bucket of historical
// purchases silently relabelled as Regular, or a neighbouring feature's
// test quietly measuring this code instead of its own.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rd = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

const REPORTS = rd('server/src/routes/reports.js');
const PAGE = rd('party-history.html');
const PAGEJS = rd('client/js/reports/party-history.js');

// This feature's half of the page script. party-history.js serves four tabs,
// and three of them have their own tables with their own column counts -- a
// rule about "the" table that reads the whole file picks up whichever table
// comes first and reports a mismatch against a table it was never about.
const PAGEJS_CAT = (() => {
  const start = PAGEJS.indexOf('// ── Category-wise totals');
  assert.ok(start > 0, 'the category block must be present in party-history.js');
  return PAGEJS.slice(start);
})();

// Only this feature's section. A rule asserted over the whole file could
// pass on the strength of code that has nothing to do with it.
const CATEGORY = (() => {
  const start = REPORTS.indexOf('// ── Category-wise totals');
  assert.ok(start > 0, 'the category section must be present in reports.js');
  const end = REPORTS.indexOf('// ── GET /api/reports/product-sales', start);
  assert.ok(end > start, 'the product-sales section must follow the category section');
  return REPORTS.slice(start, end);
})();

// Rules about SQL are checked against SQL, never against the prose
// explaining it. This section's comments legitimately discuss amount_paid,
// invoice_items and 'regular', and a scan that reads them reports code that
// does not exist.
const CODE = CATEGORY.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');

// Every template literal in the section, as a list of { name, sql }.
//
// Two things make a naive scan read the wrong text here, and both of them
// cost a rule its meaning rather than making it fail loudly:
//
//   * ledgerSql is declared with `let` above the branch and ASSIGNED inside
//     it, so a pattern anchored on const/let finds neither of its two forms
//     and every rule about the ledger silently iterates nothing.
//   * rowsSql, totalsSql and ledgerSql all embed ${source}. Captured raw,
//     their text contains that placeholder and not the FROM clause it
//     stands for -- so a rule asking "is this scoped to the tenant" reads a
//     query that mentions no table at all and passes, or fails, for a
//     reason unconnected to the SQL that is actually sent.
//
// So the sources are collected first and then substituted in, and every
// rule below runs against the query as Postgres receives it.
const SOURCES = (() => {
  const out = [];
  const re = /\bsource = `([\s\S]*?)`;/g;
  let m;
  while ((m = re.exec(CODE)) !== null) out.push(m[1]);
  assert.strictEqual(out.length, 2, 'expected one source query per mode');
  return out;
})();

// The query bodies exactly as written, ${source} and all. Rules about text
// that lives in the body itself -- the ledger's JOIN, for instance -- belong
// here, because the expanded list below holds one entry per body PER MODE
// and would count such a rule twice over.
const RAW = (() => {
  const out = [];
  const re = /\b(\w*[Ss]ql) = `([\s\S]*?)`;/g;
  let m;
  while ((m = re.exec(CODE)) !== null) out.push({ name: m[1], sql: m[2] });
  return out;
})();

const SQL = (() => {
  const out = [];
  // Any identifier ending in Sql, however it is declared or assigned.
  const re = /\b(\w*[Ss]ql) = `([\s\S]*?)`;/g;
  let m;
  while ((m = re.exec(CODE)) !== null) {
    const name = m[1];
    const body = m[2];
    if (!body.includes('${source}')) { out.push({ name, sql: body }); continue; }
    // One entry per mode, so a rule that holds for sales but not for
    // purchases cannot hide behind the other.
    SOURCES.forEach((src, i) => {
      out.push({ name: name + '[' + (i === 0 ? 'sales' : 'purchase') + ']',
        sql: body.replace('${source}', src) });
    });
  }
  assert.ok(out.length >= 6, 'expected rows, totals and ledger for both modes, got '
    + out.map(b => b.name).join(', '));
  return out;
})();

test('C1 the endpoint is registered exactly once, and only as a GET', () => {
  assert.ok(CODE.includes("router.get('/category/summary'"),
    'GET /category/summary must be registered');
  assert.strictEqual((CODE.match(/router\.get\('\/category\/summary'/g) || []).length, 1,
    'registered exactly once');
  // A report must not be reachable by a verb that writes. The workbook
  // route is the only POST in this file and it is far below this section.
  assert.ok(!/router\.(post|put|patch|delete)\(/.test(CODE),
    'this section must register no writing verb');
});

test('C2 mode is chosen from a fixed set and never reaches the SQL text', () => {
  assert.match(CODE, /CATEGORY_MODES\s*=\s*new Set\(\['sales', 'purchase'\]\)/,
    'the two modes must be a closed set');
  assert.match(CODE, /if \(!CATEGORY_MODES\.has\(mode\)\) throw bad\(/,
    'anything outside the set must be rejected, not defaulted');
  // The branch is an if/else on the validated value. The mode string itself
  // must never be concatenated into a query.
  assert.ok(!/\$\{mode\}/.test(CODE), 'mode must not be interpolated into SQL');
  assert.ok(!/\$\{req\.query/.test(CODE), 'no request value may be interpolated into SQL');
});

test('C3 every caller value is bound as a parameter', () => {
  // params starts with the tenant and grows only through categoryRange.
  assert.match(CODE, /const params = \[req\.userId\]/, 'the tenant is the first parameter');
  const pushes = CODE.match(/params\.push\([^)]*\)/g) || [];
  assert.ok(pushes.length > 0, 'dates must be pushed as parameters');
  for (const p of pushes) {
    assert.ok(/params\.push\((from|to)\)/.test(p),
      'only validated dates may be pushed, got ' + p);
  }
});

test('C4 from after to is refused rather than silently returning nothing', () => {
  assert.match(CODE, /if \(from && to && from > to\) throw bad\(/,
    'an inverted range must be an error, not an empty report');
  assert.match(CODE, /optionalDate\(req\.query\.from, 'from'\)/, 'from goes through optionalDate');
  assert.match(CODE, /optionalDate\(req\.query\.to, 'to'\)/, 'to goes through optionalDate');
});

test('C5 every query is scoped to the tenant', () => {
  assert.ok(SQL.length >= 3, 'expected the source, rows, totals and ledger queries');
  for (const { name, sql } of SQL) {
    if (!/\bFROM\b/i.test(sql)) continue;
    assert.ok(/user_id = \$1/.test(sql),
      name + ' must be scoped to user_id = $1');
  }
});

test('C6 totals are read from document headers and no item table is touched', () => {
  // transport_charge and transport_gst_amount live only on the header, and
  // round_off is not persisted at all, so a total summed from line items is
  // short by the freight on every document that carried any.
  for (const t of ['invoice_items', 'purchase_items', 'sales_return_items',
    'stock_movements', 'stock_balances', 'stock_serials']) {
    assert.ok(!new RegExp('\\b' + t + '\\b').test(CODE),
      t + ' must not be read by this section');
  }
  for (const c of ['transport_charge', 'transport_gst_amount', 'taxable_amount',
    'gst_amount', 'total_amount', 'amount_paid']) {
    assert.ok(CODE.includes(c), c + ' must be read from the header');
  }
});

test('C7 the payments ledger is joined on BOTH id and type', () => {
  const ledgers = RAW.filter(b => /ledger/i.test(b.name));
  assert.strictEqual(ledgers.length, 2, 'one ledger query per mode');
  for (const { sql } of ledgers) {
    // payments is polymorphic with no foreign key. Joining on the id alone
    // lets a purchase payment of the same id count against an invoice.
    assert.match(sql, /JOIN src ON pm\.invoice_id = src\.id AND pm\.invoice_type = src\.kind/,
      'the join must match invoice_id AND invoice_type');
    assert.match(sql, /pm\.user_id = \$1/, 'the ledger is scoped to the tenant too');
  }
});

test('C8 blank keeps its own bucket and is never folded into regular', () => {
  assert.match(CODE, /lower\(btrim\(COALESCE\(gst_category, ''\)\)\)/,
    'NULL, blank and whitespace must collapse to one key, lowercased');
  // purchases.gst_category and vendors.gst_category are nullable with no
  // default, so every purchase from before that migration is NULL. Writing
  // 'regular' over them here would move real documents into a bucket nobody
  // chose and overstate it.
  assert.ok(!/'regular'/.test(CODE),
    "this section must not substitute 'regular' for a missing category");
  // The page must name a blank category for what it is, and must keep a
  // bare fallback for the case where no count is available.
  assert.match(PAGEJS_CAT, /if \(!raw\) \{/,
    'the blank key must be handled before the shared helper is consulted');
  assert.match(PAGEJS_CAT, /return 'Not recorded';/, 'a bare fallback label');
  // gstCustomerCategoryLabel() folds an unknown value into 'regular' and
  // would return "Registered - Regular" for a blank, so the guard above it
  // is the only thing keeping the two apart on screen.
  const label = PAGEJS_CAT.slice(PAGEJS_CAT.indexOf('function phCategoryLabel'));
  const guard = label.indexOf("return 'Not recorded'");
  const helper = label.indexOf('gstCustomerCategoryLabel(raw)');
  assert.ok(guard > 0 && helper > 0, 'both paths must exist');
  assert.ok(guard < helper, 'the blank guard must come first, or blanks read as Regular');
});

test('C8b the blank bucket carries its own document count in the label', () => {
  // The count belongs in the label because the chart legend has no Documents
  // column beside it, and because the size of this bucket is the whole
  // question it raises.
  assert.match(PAGEJS_CAT, /function phCategoryLabel\(value, count\)/,
    'the label helper must accept the count');
  assert.match(PAGEJS_CAT, /'Not recorded \(' \+ n \+ \(n === 1 \? ' document\)' : ' documents\)'\)/,
    'singular and plural must both read correctly');
  // Every call site must pass it, or one surface silently loses the count.
  const calls = PAGEJS_CAT.match(/phCategoryLabel\([^)]*\)/g) || [];
  const callers = calls.filter(c => !/value, count/.test(c));
  assert.strictEqual(callers.length, 2, 'the table and the chart, got ' + callers.join(' '));
  for (const c of callers) {
    assert.match(c, /phCategoryLabel\(r\.category, r\.document_count\)/,
      'every call site must pass the count: ' + c);
  }
  // A non-numeric or zero count must not produce "Not recorded (NaN)".
  assert.match(PAGEJS_CAT, /if \(!Number\.isFinite\(n\) \|\| n <= 0\) return 'Not recorded';/,
    'a missing count must degrade to the bare label');
});

test('C9 both invoice tables are read for sales, purchases alone for purchase', () => {
  const sales = { sql: SOURCES.find(s => /b2b_invoices/.test(s)) };
  const purchase = { sql: SOURCES.find(s => !/b2b_invoices/.test(s)) };
  assert.ok(sales.sql, 'the sales source must exist');
  assert.ok(purchase.sql, 'the purchase source must exist');
  // Leaving out b2c would report only the registered half of the sales.
  assert.match(sales.sql, /\bb2c_invoices\b/, 'sales must include b2c_invoices');
  assert.match(sales.sql, /UNION ALL/, 'and union them, not join them');
  assert.match(sales.sql, /'b2b' AS kind/, 'each row must be tagged with its own type');
  assert.match(sales.sql, /'b2c' AS kind/, 'each row must be tagged with its own type');
  assert.match(purchase.sql, /\bFROM purchases\b/, 'purchase mode reads purchases');
  assert.match(purchase.sql, /'purchase' AS kind/, 'and tags its rows purchase');
  assert.ok(!/\bFROM purchases\b/.test(sales.sql), 'sales must not read purchases');
  assert.ok(!/b2[bc]_invoices/.test(purchase.sql), 'purchase must not read the invoice tables');
});

test('C10 each mode ranges on its own date column', () => {
  assert.match(CODE, /categoryRange\(params, from, to, 'invoice_date'\)/,
    'sales ranges on invoice_date');
  assert.match(CODE, /categoryRange\(params, from, to, 'purchase_date'\)/,
    'purchase ranges on purchase_date');
});

test('C11 every date leaves as characters, never as a Date', () => {
  // node-postgres turns a DATE into a JS Date at LOCAL midnight, and
  // res.json() then serialises it to UTC -- so east of Greenwich
  // 2026-09-01 goes out as 2026-08-31T18:30:00Z: a day early, and on the
  // 1st, the previous month.
  for (const { name, sql } of SQL) {
    const bare = sql.match(/\b(?:MIN|MAX)\((?:doc_date|invoice_date|purchase_date)\)/g) || [];
    for (const b of bare) {
      assert.ok(new RegExp("to_char\\(" + b.replace(/[()]/g, c => '\\' + c) + ", 'YYYY-MM-DD'\\)")
        .test(sql), name + ': ' + b + ' must be wrapped in to_char');
    }
  }
  assert.match(CODE, /to_char\(MIN\(doc_date\), 'YYYY-MM-DD'\) AS first_date/, 'first_date');
  assert.match(CODE, /to_char\(MAX\(doc_date\), 'YYYY-MM-DD'\) AS last_date/, 'last_date');
});

test('C12 the ledger cross-check is compared in integer paise', () => {
  // Two NUMERICs that print the same can differ in the last place. A report
  // that cries drift on a rounding artefact teaches the reader to ignore it.
  assert.match(CODE, /Math\.round\(Number\(totals\.total_paid \|\| 0\) \* 100\)/,
    'the header side must be rounded to paise');
  assert.match(CODE, /Math\.round\(Number\(ledger\.ledger_paid \|\| 0\) \* 100\)/,
    'the ledger side must be rounded to paise');
  assert.match(CODE, /paid_matches_ledger: headerPaid === ledgerPaid/,
    'the comparison must be on the integers, not the floats');
  assert.match(CODE, /difference_paise: headerPaid - ledgerPaid/,
    'and the gap must be reported so it can be chased');
});

test('C13 totals are returned by the server, not re-added in the browser', () => {
  // The cards, the table footer and the share column all read one set of
  // figures, so a filtered or paginated view cannot change a total.
  assert.match(CODE, /rows: rowsRes\.rows/, 'rows are returned');
  assert.match(CODE, /\n\s*totals,/, 'and the totals alongside them');
  assert.match(PAGEJS, /const t = res\.totals \|\| \{\};/,
    'the page must read the served totals');
  assert.ok(!/phCTotals[\s\S]{0,400}reduce\(/.test(PAGEJS),
    'the page must not re-add the rows to build its cards');
});

test('C14 outstanding never goes negative', () => {
  // An overpaid document would otherwise subtract from the outstanding of
  // every other document in its category.
  const outstanding = CODE.match(/\S[^\n]*AS outstanding/g) || [];
  assert.strictEqual(outstanding.length, 2,
    'outstanding must be computed once for the rows and once for the totals');
  for (const line of outstanding) {
    assert.match(line, /^GREATEST\(/, 'must floor at zero: ' + line.trim());
    assert.match(line, /, 0\) AS outstanding$/, 'the floor must be zero: ' + line.trim());
  }
});

// ─────────────────────── placement ───────────────────────
//
// The rule this file exists for most. Three other test files locate a region
// of reports.js with indexOf on a marker string. indexOf finds the FIRST
// match, so a section added above one of those markers that happens to
// reproduce it captures that slice, and the other feature's test silently
// measures this code. The first draft of this section's own comment did
// exactly that and broke two unrelated tests.
//
// This test is deliberately written so that it does NOT itself contain any
// of the marker strings as literals -- they are assembled below -- because
// a future editor copying a line out of this file into reports.js would
// otherwise reintroduce the bug.
const MARKERS = [
  'Party-wise transaction' + ' history',
  "router.post('" + '/workbook' + "'",
  '// ── GET /api/reports/' + 'product-sales'
];

test('C15 this section sits above every marker another test slices on', () => {
  const start = REPORTS.indexOf('// ── Category-wise totals');
  for (const marker of MARKERS) {
    const at = REPORTS.indexOf(marker);
    assert.ok(at > 0, 'marker must still exist in reports.js: ' + marker);
    assert.ok(start < at,
      'the category section must stay above the marker ' + marker
      + ' so the slice taken on it is unchanged');
  }
});

test('C16 no marker is reproduced inside this section or above it', () => {
  const start = REPORTS.indexOf('// ── Category-wise totals');
  for (const marker of MARKERS) {
    const first = REPORTS.indexOf(marker);
    const count = REPORTS.split(marker).length - 1;
    assert.strictEqual(count, 1,
      'the marker ' + marker + ' must occur exactly once in reports.js, or the'
      + ' slice taken on it reads the wrong region');
    assert.ok(first > start,
      'and its one occurrence must be below this section');
  }
});

// ─────────────────────── the page ───────────────────────

test('C17 the page has a fourth tab wired to the fourth pane', () => {
  assert.match(PAGE, /id="phTabCategory" onclick="phTabClick\('category'\)"/,
    'the Category tab button must call phTabClick with its own key');
  const buttons = (PAGE.match(/id="(phTab\w+)"/g) || []).length;
  const panes = (PAGE.match(/class="tab-pane/g) || []).length;
  assert.strictEqual(buttons, 4, 'four tab buttons');
  assert.strictEqual(panes, 4, 'and four panes to match them');
  // phTabClick toggles by index, so a missing pane shows a blank tab.
  assert.match(PAGEJS, /const order = \['purchase', 'sales', 'trend', 'category'\];/,
    'the key order must include category, in the same position as its pane');
});

test('C18 the pane is a sibling of the other three, not nested inside one', () => {
  // Nested, it would be shown and hidden by the Trend tab instead of its own.
  const opens = [];
  const re = /<div\b[^>]*class="tab-pane[^"]*"[^>]*>/g;
  let m;
  while ((m = re.exec(PAGE)) !== null) opens.push(m.index);
  const indents = opens.map(i => i - (PAGE.lastIndexOf('\n', i) + 1));
  assert.strictEqual(new Set(indents).size, 1,
    'all four panes must sit at the same depth, got indents ' + indents.join(','));
});

test('C19 the category report is loaded lazily, once', () => {
  assert.match(PAGEJS, /if \(tab === 'category' && !phState\.category\.payload\) phLoadCategory\(\);/,
    'the tab must load on first open and not on every click');
  assert.match(PAGEJS, /category: \{ payload: null, chart: null \}/,
    'and have its own slot in phState');
});

test('C20 every id the script writes to exists in the page, exactly once', () => {
  const ids = ['phCMode', 'phCFrom', 'phCTo', 'phCTotals', 'phCLedger',
    'phCChart', 'phCTableHead', 'phCBody', 'phCFoot'];
  for (const id of ids) {
    assert.strictEqual((PAGE.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1,
      id + ' must appear in the page exactly once');
    assert.ok(PAGEJS.includes("'" + id + "'"), id + ' must be used by the script');
  }
});

test('C21 the table, its placeholders and its footer all agree on 11 columns', () => {
  // A colspan that disagrees with the header makes the empty and loading
  // rows sit under the wrong columns.
  const pane = PAGE.slice(PAGE.indexOf('id="phCMode"'));
  const head = pane.slice(pane.indexOf('<thead>'), pane.indexOf('</thead>'));
  const ths = (head.match(/<th\b/g) || []).length;
  assert.strictEqual(ths, 11, 'eleven header cells');
  // The loading row and the empty row only. The footer's own colspan is
  // checked below against the cells beside it, which is a different sum.
  const spans = PAGEJS_CAT.match(/colspan="(\d+)" class="(?:table-loading-row|empty-state)"/g) || [];
  assert.ok(spans.length >= 2, 'the loading row and the empty row must both span the table');
  for (const span of spans) {
    assert.match(span, /^colspan="11"/,
      'every placeholder row in this tab must span all 11 columns, got ' + span);
  }
  const foot = PAGEJS_CAT.slice(PAGEJS_CAT.indexOf("phSet('phCFoot'"));
  const cells = (foot.slice(0, foot.indexOf('</tr>')).match(/<td/g) || []).length;
  const colspan = Number((foot.match(/colspan="(\d+)"/) || [0, 0])[1]);
  assert.strictEqual(cells - 1 + colspan, 11,
    'the footer must cover all 11 columns, got ' + cells + ' cells spanning ' + colspan);
});

test('C22 the mode select reloads the report when it changes', () => {
  // Changing Sales to Purchases without refetching would leave the previous
  // mode's rows on screen under the new mode's heading.
  assert.match(PAGE, /id="phCMode" class="form-control" onchange="phLoadCategory\(\)"/,
    'the mode select must refetch on change');
  assert.match(PAGEJS, /q\.push\('mode=' \+ encodeURIComponent\(phVal\('phCMode'\) \|\| 'sales'\)\)/,
    'and the chosen mode must be sent');
});

test('C23 the chart is destroyed before it is redrawn', () => {
  // Chart.js keeps a registry per canvas. Drawing twice over one canvas
  // without destroying leaks the old chart and its tooltips fight.
  const draw = PAGEJS.slice(PAGEJS.indexOf('function phDrawCategoryChart'));
  const destroy = draw.indexOf('phState.category.chart.destroy()');
  const create = draw.indexOf('new Chart(');
  assert.ok(destroy > 0, 'the previous chart must be destroyed');
  assert.ok(destroy < create, 'and destroyed before the new one is made');
});

test('C24 the page script carries a bumped cache key wherever it is referenced', () => {
  // Assets are cached by their ?v= and nothing else. The script changed, so
  // every page that loads it must ask for a new key or browsers keep running
  // the old copy.
  const refs = [];
  for (const f of fs.readdirSync(ROOT).filter(f => f.endsWith('.html'))) {
    const html = rd(f);
    const m = html.match(/client\/js\/reports\/party-history\.js\?v=(\d+)/);
    if (m) refs.push([f, Number(m[1])]);
  }
  assert.ok(refs.length > 0, 'the script must be referenced by at least one page');
  for (const [f, v] of refs) {
    assert.ok(v >= 3, f + ' must request v=3 or later, got v=' + v);
  }
});

test('C25 the feature adds no migration and no schema change', () => {
  const manifest = JSON.parse(rd('server/db/migrations/_manifest.json'));
  assert.deepStrictEqual(manifest.order.filter(f => /category.?report|category.?wise/i.test(f)), [],
    'this report reads columns that already exist');
  // It reads gst_category, which an EARLIER migration added to the purchase
  // side. That migration must still be in the manifest, or a fresh database
  // would not have the column this report groups by.
  assert.ok(manifest.order.includes('migration_vendor_purchase_gst_category.sql'),
    'the migration that adds gst_category to vendors and purchases must remain');
});

test('C26 server/public mirrors the two files this feature changed', () => {
  for (const [a, b] of [
    ['party-history.html', 'server/public/party-history.html'],
    ['client/js/reports/party-history.js', 'server/public/client/js/reports/party-history.js']
  ]) {
    assert.strictEqual(rd(b), rd(a), b + ' must be byte-identical to ' + a);
  }
});

test('C27 the vocabulary comes from the one shared list, not a second copy', () => {
  const UTILS = rd('client/js/utilities/utils.js');
  assert.match(UTILS, /GST_CUSTOMER_CATEGORIES/, 'the shared list must exist');
  assert.match(PAGEJS, /gstCustomerCategoryLabel\(raw\)/,
    'labels must come from the shared helper');
  assert.match(PAGEJS, /gstCustomerCategorySpec\(raw\)/,
    'and so must the GSTR-1 table each category feeds');
  // A second list here would drift from the forms the moment either changed.
  const cat = PAGEJS.slice(PAGEJS.indexOf('// ── Category-wise totals'));
  assert.ok(!/\bcomposition\b[\s\S]{0,80}\bsez\b/i.test(cat),
    'this file must not restate the category vocabulary');
});
