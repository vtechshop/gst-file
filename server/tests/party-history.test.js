// Party-wise Transaction History, checked where it can be checked without a
// database: the shape of the SQL, the page's markup, the shared navigation
// hook, the mirror and the cache keys.
//
// These are the rules the feature is only correct BECAUSE of, and each is a
// real defect if it regresses -- a party total that quietly omits freight,
// an invoice that picks up another invoice's lines, a trend that loses a
// month at every boundary. Someone changing this SQL later should have to
// change a test that says why.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rd = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

const REPORTS = rd('server/src/routes/reports.js');
const PAGE = rd('party-history.html');
const PAGEJS = rd('client/js/reports/party-history.js');
const ACCESS = rd('client/js/core/access.js');
const MODULES = rd('shared/access-modules.js');

// Only the section this feature added. A rule asserted over the whole file
// could pass on the strength of code that has nothing to do with it.
const PARTY = (() => {
  const start = REPORTS.indexOf('Party-wise transaction history');
  assert.ok(start > 0, 'the party history section must be present in reports.js');
  // Bounded at the next section, not at end of file. The workbook route
  // follows this one and is a POST that must stay a POST, so a slice
  // running to EOF would make PH1 and PH8 read it as part of this feature
  // and fail for a reason that has nothing to do with this feature.
  const end = REPORTS.indexOf('// ── POST /api/reports/workbook', start);
  assert.ok(end > start, 'the workbook section must follow the party section');
  return REPORTS.slice(start, end);
})();

// Rules about the SQL are checked against the SQL and not against the prose
// explaining it. The comments here legitimately quote things like "ON
// DELETE SET NULL", and a scan that reads them reports a write that does
// not exist -- which is how the first version of this file failed.
const PARTY_CODE = PARTY.split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');

// Every template literal assigned to a *Sql name, as a LIST. Not an object
// keyed by name: both modules declare a `summarySql`, and merging them
// would hide one of the two from every rule below.
const SQL = (() => {
  const out = [];
  const re = /const (\w*[Ss]ql) = `([\s\S]*?)`;/g;
  let m;
  while ((m = re.exec(PARTY)) !== null) out.push({ name: m[1], sql: m[2] });
  return out;
})();
const summaries = SQL.filter(b => /summarySql/i.test(b.name));

test('PH1 all five endpoints are registered, and only as GET', () => {
  for (const route of ['/party/vendors', '/party/purchases', '/party/customers',
    '/party/sales', '/party/trend']) {
    assert.ok(PARTY.includes("router.get('" + route + "'"), route + ' must be registered');
  }
  const verbs = PARTY_CODE.match(/router\.(get|post|put|patch|delete)\(/g) || [];
  assert.ok(verbs.length >= 5, 'routes must be registered');
  for (const v of verbs) assert.strictEqual(v, 'router.get(', 'only GET routes belong here');
});

test('PH2 a party total is never built by summing line items', () => {
  // Rule 1. transport_charge/transport_gst_amount exist only on the header
  // and round_off is not stored at all, so a summary that joined the item
  // tables would report less than the documents were actually billed for.
  assert.strictEqual(summaries.length, 2, 'both modules must have their own summary query');
  for (const { name, sql } of summaries) {
    assert.ok(!/purchase_items/.test(sql), name + ' must not join purchase_items');
    assert.ok(!/invoice_items/.test(sql), name + ' must not join invoice_items');
    assert.match(sql, /SUM\(\s*(p\.)?total_amount\s*\)/, name + ' must total the header total_amount');
  }
});

test('PH3 the summary reports transport charge and transport GST from the header', () => {
  assert.strictEqual(summaries.length, 2, 'both summary queries must be found');
  for (const { name, sql } of summaries) {
    assert.match(sql, /transport_charge/, name + ' must report transport charge');
    assert.match(sql, /transport_gst_amount/, name + ' must report transport GST');
  }
});

test('PH4 invoice_items and payments are joined on invoice_type as well as invoice_id', () => {
  // Rule 2: the link is polymorphic and has no foreign key, so joining on
  // the id alone lets a b2b invoice pick up a b2c invoice's lines.
  const joins = PARTY.match(/invoice_items\s+it[\s\S]{0,200}?it\.user_id/g) || [];
  assert.ok(joins.length >= 2, 'expected at least two invoice_items joins, found ' + joins.length);
  for (const j of joins) {
    assert.match(j, /it\.invoice_id = inv\.id/, 'join must match the id');
    assert.match(j, /it\.invoice_type = inv\.type_key/, 'join must ALSO match the type');
  }
  assert.match(PARTY, /pay\.invoice_id = inv\.id AND pay\.invoice_type = inv\.type_key/,
    'the sales ledger join must match invoice_type too');
  assert.match(PARTY, /pay\.invoice_type = 'purchase'/,
    'the purchase ledger join must pin invoice_type to purchase');
});

test('PH5 every date leaves as characters, via to_char', () => {
  // Rule 3: node-postgres returns a DATE as a local-midnight Date and
  // res.json() shifts it to UTC, moving an invoice a day earlier and, on
  // the first of a month, into the month before.
  for (const alias of ['document_date', 'first_date', 'last_date']) {
    // [\s\S]*? and not [^)]*: the argument is MIN(p.purchase_date), whose
    // own closing paren would end a [^)] match too early.
    assert.match(PARTY, new RegExp('to_char\\([\\s\\S]*?\\) AS ' + alias),
      alias + ' must be produced by to_char');
  }
  assert.match(PARTY, /to_char\(d, '\$\{fmt\}'\) AS period/,
    'the trend bucket label must come from to_char');
  assert.match(PARTY, /GROUP BY to_char\(d, '\$\{fmt\}'\)/,
    'the trend must group by the SQL-formatted period, not by a JS-derived one');
  // And no projection hands a date back raw. Checked per line and only on
  // lines that are not already a to_char(), because "inv.invoice_date" of
  // course appears INSIDE to_char(inv.invoice_date, 'YYYY-MM-DD') -- which
  // is the thing being required, not a violation of it.
  const raw = PARTY.split('\n').filter(l => /^\s{2,}(inv|p|it|pi)\.\w*_date\s*(,|$)/.test(l)
    && !/to_char/.test(l));
  assert.deepStrictEqual(raw, [], 'these projections return a DATE without to_char');
});

test('PH6 the trend format and mode come from validated enums, never from caller text', () => {
  assert.match(PARTY, /TREND_GRAINS\.has\(grain\)/, 'grain must be validated');
  assert.match(PARTY, /TREND_MODES\.has\(mode\)/, 'mode must be validated');
  assert.match(PARTY, /const fmt = grain === 'year' \? 'YYYY' : 'YYYY-MM';/,
    'fmt must be derived from the validated enum by code');
});

test('PH7 amount_paid is reported against the payments ledger, not instead of it', () => {
  // Rule 4.
  assert.match(PARTY, /paid_matches_ledger/, 'the response must carry the cross-check');
  assert.match(PARTY, /difference_paise/, 'and the size of any disagreement');
  assert.match(PARTY, /headerPaid === ledgerPaid/, 'compared as integers');
  assert.match(PARTY, /\* 100\)/, 'in paise, so two numeric strings are not compared as floats');
  assert.match(PAGEJS, /paid_matches_ledger/, 'the page must show the result either way');
});

test('PH8 nothing in this feature writes', () => {
  // Requirement 11: no writes to business records. Over the code, not the
  // comments, for the reason given above PARTY_CODE.
  for (const word of ['INSERT', 'UPDATE ', 'DELETE', 'TRUNCATE', 'ALTER', 'CREATE TABLE', 'DROP']) {
    assert.ok(!PARTY_CODE.includes(word),
      'the party history section must contain no ' + word.trim() + ' statement');
  }
});

test('PH9 the tenant comes from the token and every value is bound', () => {
  assert.match(PARTY, /const params = \[req\.userId\]/, 'userId must be the first bound value');
  assert.ok(!/user_id = \$\{/.test(PARTY), 'user_id must never be interpolated');
  assert.ok(!/req\.query\.user_id/.test(PARTY), 'a tenant id must never come from the query string');
  // Every query passes a named parameters array, and none omits one --
  // which is what interpolating a value instead would look like. Counted
  // rather than matched per call: several queries are inline template
  // literals full of their own brackets, so a /pool\.query\([^)]*\)/ ends
  // at the first paren in the SQL and never sees the arguments.
  const calls = (PARTY_CODE.match(/pool\.query\(/g) || []).length;
  const bound = (PARTY_CODE.match(/,\s*params\)/g) || []).length
    + (PARTY_CODE.match(/,\s*rowsParams\)/g) || []).length;
  assert.ok(calls >= 8, 'expected the party queries, found ' + calls);
  assert.strictEqual(bound, calls,
    'every pool.query must be given a bound parameters array: ' + calls
    + ' calls but ' + bound + ' bound');
});

test('PH10 a vendor_id is validated before it is cast to uuid', () => {
  // An unchecked value reaching ::uuid is a 500, not a 400.
  assert.match(PARTY, /UUID_RE\.test\(vendorId\)/, 'vendor_id must be checked');
  assert.match(PARTY, /::uuid/, 'and only then cast');
});

test('PH11 page size and top-N are clamped, and the window is bound', () => {
  assert.match(PARTY, /Math\.min\(PARTY_PAGE_MAX/, 'page size must be clamped');
  assert.match(PARTY, /Math\.min\(PARTY_TOP_MAX/, 'top must be clamped');
  assert.match(PARTY, /LIMIT \$\$\{rowsParams\.length - 1\} OFFSET \$\$\{rowsParams\.length\}/,
    'the page window must be bound, not interpolated');
});

test('PH12 a document with no line items still appears in its party history', () => {
  // An inner join would hide the document while its money stayed in the
  // summary, so the table and the totals would disagree with no clue why.
  assert.match(PARTY, /LEFT JOIN purchase_items/, 'purchases must LEFT JOIN their items');
  assert.match(PARTY, /LEFT JOIN invoice_items/, 'invoices must LEFT JOIN their items');
});

test('PH13 the page carries its three tabs and the columns the brief asked for', () => {
  for (const id of ['phTabPurchase', 'phTabSales', 'phTabTrend']) {
    assert.ok(PAGE.includes('id="' + id + '"'), id + ' must exist');
  }
  // This asserted a literal three panes until the Category report was added
  // to the same page as a fourth tab. The count is not the invariant and
  // never was -- what matters is that every tab button has a pane, because
  // phTabClick() pairs them BY INDEX, so one more button than pane shows a
  // blank tab and one more pane than button hides a report completely.
  // The three tabs this feature owns are still named above, so they cannot
  // be removed under cover of the count being flexible.
  const buttons = (PAGE.match(/class="tab-btn/g) || []).length;
  const panes = (PAGE.match(/class="tab-pane/g) || []).length;
  assert.ok(buttons >= 3, 'at least this feature\'s three tabs, got ' + buttons);
  assert.strictEqual(panes, buttons, 'every tab button must have exactly one pane');
  for (const head of ['Date', 'Product', 'Qty', 'Rate', 'GST %', 'Line Total']) {
    assert.ok(PAGE.includes('>' + head + '<'), 'column ' + head + ' must be present');
  }
  assert.ok(PAGE.includes('>Purchase No<'), 'purchase number column');
  assert.ok(PAGE.includes('>Invoice No<'), 'invoice number column');
  // A placeholder row must span the real column count or the table renders
  // a short row.
  assert.ok(PAGE.includes('colspan="13"'), 'placeholder rows must span 13 columns');
  for (const body of ['phPBody', 'phSBody', 'phTLeaders', 'phPPager', 'phSPager', 'phTChart']) {
    assert.ok(PAGE.includes('id="' + body + '"'), body + ' must exist');
  }
});

test('PH14 the original document is opened by the existing routes', () => {
  // Requirement 8: reuse, do not invent a viewer.
  assert.match(PAGEJS, /'purchases\.html\?id=' \+ encodeURIComponent/, 'purchases.html?id=');
  assert.match(PAGEJS, /'invoice\.html\?id=' \+ encodeURIComponent/, 'invoice.html?id=');
});

test('PH15 Chart.js comes from a CSP-allowed host and nothing comes from the blocked one', () => {
  const app = rd('server/src/app.js');
  const allow = app.slice(app.indexOf("d['script-src']"), app.indexOf("d['script-src-attr']"));
  assert.match(allow, /cdn\.jsdelivr\.net/, 'jsdelivr must be allowlisted');
  assert.match(PAGE, /src="https:\/\/cdn\.jsdelivr\.net\/npm\/chart\.js"/,
    'Chart.js must load from jsdelivr');
  assert.ok(!/src="https:\/\/cdn\.sheetjs\.com/.test(PAGE),
    'nothing may be LOADED from the CSP-blocked host (naming it in a comment is fine)');
  assert.match(PAGEJS, /phState\.trend\.chart\.destroy\(\)/,
    'the old chart must be destroyed or the second Apply throws');
});

test('PH16 the page totals come from the server summary, never from the rows on screen', () => {
  // Rule 1 on the client side. A reduce over the rendered rows would drop
  // freight and would change as the user turned pages.
  assert.match(PAGEJS, /const s = res\.summary \|\| \{\}/, 'cards must read the server summary');
  assert.ok(!/rows\.reduce/.test(PAGEJS), 'the page must not total the row array');
});

test('PH17 the nav link is injected once, for everyone, before the permission walk', () => {
  // Requirement 10: one shared hook instead of 78 hand-edited sidebars.
  assert.match(ACCESS, /party-history\.html/, 'the link must be declared');
  assert.match(ACCESS, /function addModuleLinks\(\)/, 'the injector must exist');
  const i = ACCESS.indexOf('addModuleLinks();');
  const j = ACCESS.indexOf('applySidebar();');
  assert.ok(i > 0 && j > 0 && i < j,
    'addModuleLinks() must run BEFORE applySidebar(), or the link is the one '
    + 'sidebar item that no permission can hide');
  assert.match(ACCESS, /spec\.href \+ '"\]'\)\) continue;/,
    'injection must skip a link that is already there');
  // And no page carries the link by hand, which is the whole point.
  const pages = fs.readdirSync(ROOT).filter(f => f.endsWith('.html') && f !== 'party-history.html');
  assert.deepStrictEqual(pages.filter(f => rd(f).includes('party-history.html')), [],
    'no sidebar should name the page by hand');
});

test('PH18 the page is registered against a module, so it can be gated at all', () => {
  assert.match(MODULES, /'party-history\.html'/, 'the page must belong to a module');
  const reports = MODULES.slice(MODULES.indexOf("key: 'reports'"), MODULES.indexOf("key: 'reports'") + 400);
  assert.ok(reports.includes("'party-history.html'"),
    'it belongs to the reports module, whose api list already covers /reports');
});

test('PH19 both changed shared assets carry one cache key, on every page', () => {
  // These assets are cached by their ?v= and only by that, so a changed
  // file served under its old key is a browser running last week's code.
  //
  // What is pinned is a FLOOR and an agreement, not an exact number: this
  // feature took access.js to v=3 and access-modules.js to v=2, and a later
  // feature changing either one must move it again (bank accounts took them
  // to 4 and 3). The failure this guards against is a page left behind on
  // an older key than its neighbours, which is what the sweep gets wrong.
  const FLOOR = { 'client/js/core/access.js': 3, 'shared/access-modules.js': 2 };
  const pages = fs.readdirSync(ROOT).filter(f => f.endsWith('.html'));
  const seen = {};
  const offenders = [];
  for (const f of pages) {
    const src = rd(f);
    if (!src.includes('core/access.js')) continue;
    for (const [asset, floor] of Object.entries(FLOOR)) {
      const m = new RegExp(asset.replace(/\./g, '\\.') + '\\?v=(\\d+)').exec(src);
      if (!m) { offenders.push(f + ' (' + asset + ' unversioned)'); continue; }
      const v = Number(m[1]);
      if (v < floor) offenders.push(f + ' (' + asset + ' at v=' + v + ', below v=' + floor + ')');
      if (seen[asset] === undefined) seen[asset] = v;
      else if (seen[asset] !== v) offenders.push(f + ' (' + asset + ' at v=' + v + ', others at v=' + seen[asset] + ')');
    }
  }
  assert.deepStrictEqual(offenders, [], 'every page must reference the same, bumped versions');
});

test('PH20 server/public is a byte-identical mirror of every file this feature touched', () => {
  for (const [a, b] of [
    ['party-history.html', 'server/public/party-history.html'],
    ['client/js/reports/party-history.js', 'server/public/client/js/reports/party-history.js'],
    ['client/js/core/access.js', 'server/public/client/js/core/access.js'],
    ['shared/access-modules.js', 'server/shared/access-modules.js']
  ]) {
    assert.strictEqual(rd(b), rd(a), b + ' must be byte-identical to ' + a);
  }
});

test('PH21 the feature added no migration, no table and no schema change', () => {
  // Requirement 11. It reads tables that already existed.
  const manifest = JSON.parse(rd('server/db/migrations/_manifest.json'));
  assert.deepStrictEqual(manifest.order.filter(f => /party/i.test(f)), [],
    'no migration belongs to this feature');
  // As a TABLE name: party_name and party_gstin are pre-existing COLUMNS on
  // delivery challans and e-way bills, nothing to do with this feature.
  const schema = rd('server/db/schema/schema.sql');
  const tables = (schema.match(/CREATE TABLE IF NOT EXISTS ([a-z0-9_]+)/g) || [])
    .map(t => t.split(' ').pop());
  assert.deepStrictEqual(tables.filter(t => /^party/.test(t)), [],
    'this feature reads tables that already existed');
});

test('PH22 every helper the page calls is provided by a script the page loads', () => {
  // This is the defect the visible browser caught and no unit test did: the
  // page called paymentStatusBadge(), which lives in js/pages/payments.js,
  // and did not load that file. The table threw ReferenceError and rendered
  // nothing -- while the summary cards above it, which need no helper, drew
  // perfectly. So the page looked half-working rather than broken.
  //
  // Checked generically, so the next borrowed helper cannot repeat it.
  const scripts = [...PAGE.matchAll(/<script src="([^"]+)"/g)]
    .map(m => m[1].split('?')[0])
    .filter(s => !/^https?:/.test(s));

  // Identifiers called as functions, minus method calls (preceded by a dot)
  // and minus the page's own definitions.
  const own = new Set([...PAGEJS.matchAll(/(?:async )?function ([A-Za-z0-9_$]+)/g)].map(m => m[1]));
  const called = new Set();
  for (const m of PAGEJS.matchAll(/(^|[^.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) called.add(m[2]);

  // Language and browser globals, plus the one CDN library the page loads.
  const BUILTIN = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function',
    'typeof', 'new', 'await', 'async', 'Number', 'String', 'Boolean', 'Object', 'Array',
    'Set', 'Map', 'JSON', 'Math', 'Date', 'RegExp', 'Error', 'Promise', 'parseInt',
    'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent',
    'setTimeout', 'clearTimeout', 'fetch', 'require', 'Chart', 'document', 'window',
    'console', 'alert', 'confirm', 'localStorage']);

  // Where each client-side helper is defined.
  const sources = [];
  const walk = dir => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = dir + '/' + e.name;
      if (e.isDirectory()) walk(rel);
      else if (e.name.endsWith('.js')) sources.push(rel);
    }
  };
  walk('client/js');
  walk('shared');
  const definedIn = new Map();
  for (const f of sources) {
    for (const m of rd(f).matchAll(/(?:^|\n)\s*(?:async )?function ([A-Za-z0-9_$]+)/g)) {
      if (!definedIn.has(m[1])) definedIn.set(m[1], []);
      definedIn.get(m[1]).push(f);
    }
  }

  const unmet = [];
  for (const name of called) {
    if (own.has(name) || BUILTIN.has(name)) continue;
    const where = definedIn.get(name);
    if (!where) continue;                     // not a client helper at all
    if (where.some(f => scripts.includes(f))) continue;   // a loaded file provides it
    unmet.push(name + ' (defined in ' + where.join(', ') + ')');
  }
  assert.deepStrictEqual(unmet.sort(), [],
    'party-history.html must load a script that defines each of these');
});

test('PH23 an empty identity half is distinguished from an absent one', () => {
  // The blank-phone bug: branching on truthiness made "phone=" mean "any
  // phone", so the blank-phone group opened every invoice under that name
  // and the detail panel contradicted the picker row that was clicked.
  assert.match(PARTY, /const hasName = req\.query\.name !== undefined;/,
    'presence of the name parameter must be tested, not its truthiness');
  assert.match(PARTY, /const hasPhone = req\.query\.phone !== undefined;/,
    'presence of the phone parameter must be tested, not its truthiness');
  assert.match(PARTY, /if \(hasName\) \{ params\.push\(name\.toLowerCase\(\)\)/,
    'the name filter must be applied on presence');
  assert.match(PARTY, /if \(hasPhone\) \{ params\.push\(phone\)/,
    'the phone filter must be applied on presence');
  // The old form must be gone, or an empty half silently means "any" again.
  assert.ok(!/if \(name\) \{ params\.push/.test(PARTY), 'the truthiness branch must be gone');
  assert.ok(!/if \(phone\) \{ params\.push/.test(PARTY), 'the truthiness branch must be gone');
  // Both blank is not a party and is refused rather than answered.
  assert.match(PARTY, /if \(!name && !phone\) throw bad\(/, 'both-blank must be a 400');
});

test('PH24 the page always sends both halves of the customer identity', () => {
  // Including when one is empty -- an empty string is a real answer here,
  // meaning "billed with no number".
  assert.match(PAGEJS, /q\.push\('name=' \+ encodeURIComponent\(p\.customer_name \|\| ''\)\);/,
    'the name must always be sent');
  assert.match(PAGEJS, /q\.push\('phone=' \+ encodeURIComponent\(p\.phone \|\| ''\)\);/,
    'the phone must always be sent');
  assert.ok(!/if \(p\.phone\) q\.push\('phone=/.test(PAGEJS),
    'the conditional that dropped an empty phone must be gone');
  assert.ok(!/if \(p\.customer_name\) q\.push\('name=/.test(PAGEJS),
    'and the one that dropped an empty name');
});

test('PH25 the unused truncation flag is gone, not merely unread', () => {
  assert.ok(!/PARTY_MAX_ROWS/.test(PARTY), 'the constant must be removed');
  assert.ok(!/truncated/.test(PARTY), 'and the flag it fed');
  // The page shape the client relies on is otherwise unchanged.
  assert.match(PARTY, /page_count: Math\.max\(1, Math\.ceil\(lineCount \/ size\)\)/,
    'page_count must survive the removal');
});
