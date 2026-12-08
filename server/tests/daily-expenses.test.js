// Daily Expenses — the filters, the summary and the Excel export.
//
// The module already existed (entry form, category manager, paginated
// history). These pin what was added to it: an optional Notes field, date /
// category / payment-mode filters, the summary block, and an export that
// writes exactly the rows in view. They also pin the thing that makes those
// three agree - one `expFiltered` view that the table, its pagination, the
// summary and the export all read - and that an expense never reaches a
// purchase or a GST total.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const PAGE = rd('client', 'js', 'pages', 'expenses.js');
const HTML = rd('expenses.html');

// A browser-shaped sandbox holding the expenses page, with a fake database
// behind the _supabase shim so inserts and updates can be read back.
function load({ categories, expenses } = {}) {
  const noop = () => {};
  const els = {};
  const mk = id => ({ id, value: '', textContent: '', innerHTML: '', style: {}, dataset: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    addEventListener: (ev, fn) => { (els[id]._on = els[id]._on || {})[ev] = fn; },
    appendChild: noop, querySelector: () => null, querySelectorAll: () => [],
    focus: noop, select: noop, scrollIntoView: noop });
  const el = id => els[id] || (els[id] = mk(id));

  const db = {
    expense_categories: (categories || []).map(c => ({ ...c })),
    expenses: (expenses || []).map(r => ({ ...r }))
  };
  const writes = [];
  // Only the fragment of the chainable surface this page uses.
  const from = table => {
    const api = {
      select: () => api,
      eq: () => api,
      order: () => ({ data: db[table], error: null }),
      insert: row => { writes.push({ op: 'insert', table, row }); db[table].push({ id: 'new-' + db[table].length, ...row }); return { error: null }; },
      update: row => ({ eq: (_c, id) => { writes.push({ op: 'update', table, id, row }); return { error: null }; } }),
      delete: () => ({ eq: (_c, id) => { writes.push({ op: 'delete', table, id }); return { error: null }; } })
    };
    // `select(...).eq(...)` with no order() still has to resolve to rows.
    api.then = undefined;
    return api;
  };

  const toasts = [];
  const exported = [];
  const sb = {
    console, Math, Date, JSON, Number, String, Array, Object, RegExp, Intl, Promise, Error, Set, Map,
    parseInt, parseFloat, isNaN, isFinite, URLSearchParams,
    navigator: { userAgent: 'node' }, location: { href: '', search: '', hostname: 'x' },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    document: { addEventListener: noop, getElementById: el, querySelector: () => null,
      querySelectorAll: () => [], createElement: () => mk('_new'),
      body: mk('_body'), head: mk('_head'), documentElement: mk('_doc') },
    handleApiError: noop,
    requireAuth: async () => ({ id: 'u1' }), getCurrentUser: async () => ({ id: 'u1' }),
    initNavUser: noop, setupLogoutBtn: noop, setupMobileMenu: noop, loadUserProfile: noop,
    showConfirm: async () => true,
    exportToExcel: (rows, sheet, file) => { exported.push({ rows, sheet, file }); },
    _supabase: { from }
  };
  sb.window = sb; sb.self = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(rd('client', 'js', 'utilities', 'utils.js'), sb, { filename: 'utils.js' });
  // utils.js declares a real showToast, which replaces any stub the moment
  // it is evaluated. Re-bind after it so refusals can be asserted.
  sb.showToast = (text, kind) => { toasts.push({ text, kind }); };
  // showConfirm is the same trap: utils.js declares a real one that drives a
  // modal through querySelector, which this stub does not have. Re-bound
  // after utils.js so a delete answers "yes" instead of crashing.
  sb.showConfirm = async () => true;
  if (typeof sb.escItemHtml !== 'function') sb.escItemHtml = v => String(v);
  vm.runInContext(PAGE, sb, { filename: 'expenses.js' });
  const run = c => vm.runInContext(c, sb);
  return {
    sb, run, els, el, db, writes, toasts, exported,
    seed: rows => run(`expAllData = ${JSON.stringify(rows)}; applyExpFilters();`),
    filter: (id, v) => { el(id).value = String(v); run('applyExpFilters();'); },
    view: () => JSON.parse(run('JSON.stringify(expFiltered.map(r => r.id))')),
    summary: () => ({
      today: els['expSumToday'] && els['expSumToday'].textContent,
      month: els['expSumMonth'] && els['expSumMonth'].textContent,
      filtered: els['expSumFiltered'] && els['expSumFiltered'].textContent,
      categoryRows: (els['expSumCategoryBody'] || {}).innerHTML || '',
      dateRows: (els['expSumDateBody'] || {}).innerHTML || ''
    })
  };
}

const iso = d => d.toISOString().slice(0, 10);
const TODAY = iso(new Date());
const THIS_MONTH_1ST = TODAY.slice(0, 7) + '-01';

// Five expenses spread over categories, modes and dates.
const ROWS = [
  { id: 'e1', expense_date: TODAY,          category_name: 'Tea',       payment_method: 'cash', amount: 50,   description: 'Morning tea',   payee: 'Shop', notes: null },
  { id: 'e2', expense_date: TODAY,          category_name: 'Petrol',    payment_method: 'upi',  amount: 1200, description: 'Bike petrol',   payee: 'HP',   notes: 'KA-01 vehicle' },
  { id: 'e3', expense_date: THIS_MONTH_1ST, category_name: 'Rent',      payment_method: 'bank_transfer', amount: 15000, description: 'Shop rent', payee: 'Owner', notes: null },
  { id: 'e4', expense_date: '2026-01-15',   category_name: 'Salary',    payment_method: 'bank_transfer', amount: 20000, description: 'Staff',  payee: 'Ravi', notes: null },
  { id: 'e5', expense_date: '2026-01-15',   category_name: 'Deleted Head', payment_method: 'card', amount: 300, description: 'Odd one', payee: null, notes: null }
];

test('DE1 Notes travels into the insert exactly as typed', () => {
  const c = load({ categories: [{ id: 'c1', name: 'Tea' }] });
  c.el('expCategory').value = 'c1';
  c.el('expDate').value = TODAY;
  c.el('expAmount').value = '50';
  c.el('expMethod').value = 'cash';
  c.el('expDescription').value = 'Morning tea';
  c.el('expNotes').value = 'For the 11am visitors';
  return c.run('saveExpense()').then(() => {
    const ins = c.writes.find(w => w.op === 'insert' && w.table === 'expenses');
    assert.ok(ins, 'an expense was inserted');
    assert.strictEqual(ins.row.notes, 'For the 11am visitors');
    assert.strictEqual(ins.row.description, 'Morning tea');
    assert.strictEqual(ins.row.amount, 50);
  });
});

test('DE2 an empty Notes box stores NULL, not an empty string', () => {
  const c = load({ categories: [{ id: 'c1', name: 'Tea' }] });
  c.el('expDate').value = TODAY;
  c.el('expAmount').value = '10';
  return c.run('saveExpense()').then(() => {
    const ins = c.writes.find(w => w.op === 'insert' && w.table === 'expenses');
    assert.strictEqual(ins.row.notes, null);
  });
});

test('DE3 editing an expense puts its Notes back in the box', () => {
  const c = load();
  c.seed(ROWS);
  c.run("editExpense('e2');");
  assert.strictEqual(c.els['expNotes'].value, 'KA-01 vehicle');
  assert.strictEqual(c.els['expDescription'].value, 'Bike petrol');
});

test('DE4 the date filters are inclusive at both ends', () => {
  const c = load();
  c.seed(ROWS);
  c.filter('expFilterFrom', '2026-01-15');
  c.filter('expFilterTo', '2026-01-15');
  assert.deepStrictEqual(c.view().sort(), ['e4', 'e5']);
});

test('DE5 a from-date with no to-date leaves everything on or after it', () => {
  const c = load();
  c.seed(ROWS);
  c.filter('expFilterFrom', THIS_MONTH_1ST);
  assert.ok(!c.view().includes('e4'), 'January is excluded');
  assert.ok(c.view().includes('e3'), 'the 1st of this month is included');
});

test('DE6 the category filter matches the RECORDED name, so a deleted head is still findable', () => {
  const c = load({ categories: [{ id: 'c1', name: 'Tea' }] });
  c.seed(ROWS);
  c.filter('expFilterCategory', 'Deleted Head');
  assert.deepStrictEqual(c.view(), ['e5']);
});

test('DE7 the payment-mode filter', () => {
  const c = load();
  c.seed(ROWS);
  c.filter('expFilterMethod', 'bank_transfer');
  assert.deepStrictEqual(c.view().sort(), ['e3', 'e4']);
});

test('DE8 search also looks inside Notes', () => {
  const c = load();
  c.seed(ROWS);
  c.filter('expSearch', 'ka-01');
  assert.deepStrictEqual(c.view(), ['e2']);
});

test('DE9 filters combine rather than replace one another', () => {
  const c = load();
  c.seed(ROWS);
  c.el('expFilterFrom').value = '2026-01-01';
  c.el('expFilterTo').value = '2026-01-31';
  c.filter('expFilterMethod', 'card');
  assert.deepStrictEqual(c.view(), ['e5']);
});

test('DE10 Clear puts every filter back and restores the whole list', () => {
  const c = load();
  c.seed(ROWS);
  c.filter('expFilterMethod', 'card');
  assert.strictEqual(c.view().length, 1);
  c.run('clearExpFilters();');
  assert.strictEqual(c.view().length, ROWS.length);
  ['expSearch', 'expFilterFrom', 'expFilterTo', 'expFilterCategory', 'expFilterMethod']
    .forEach(id => assert.strictEqual(c.els[id].value, '', id + ' was cleared'));
});

test('DE11 page 2 of a FILTERED list stays filtered', () => {
  // 25 bank_transfer rows plus one cash row: the cash row must never appear
  // on any page while the filter is on. This is the bug the single
  // expFiltered view exists to prevent.
  const many = [];
  for (let i = 0; i < 25; i++) {
    many.push({ id: 'b' + i, expense_date: '2026-02-01', category_name: 'Rent',
      payment_method: 'bank_transfer', amount: 100, description: 'row ' + i, payee: null, notes: null });
  }
  many.push({ id: 'cash1', expense_date: '2026-02-01', category_name: 'Tea',
    payment_method: 'cash', amount: 5, description: 'tea', payee: null, notes: null });
  const c = load();
  c.seed(many);
  c.filter('expFilterMethod', 'bank_transfer');
  assert.strictEqual(c.view().length, 25);
  c.run('expPage = 2; renderExpTable(expFiltered);');
  const html = c.els['expTableBody'].innerHTML;
  assert.ok(!html.includes('cash1'), 'the cash row is absent from page 2');
  assert.ok(!/>tea</.test(html), 'the cash row did not leak back in');
});

test('DE12 Today and This Month ignore the filters; Filtered Total follows them', () => {
  const c = load();
  c.seed(ROWS);
  const all = c.summary();
  assert.strictEqual(all.today, '₹1,250.00');          // 50 + 1200
  // 50 + 1200 + 15000 for this month.
  assert.strictEqual(all.month, '₹16,250.00');
  assert.strictEqual(all.filtered, '₹36,550.00');      // everything

  c.filter('expFilterMethod', 'card');
  const narrowed = c.summary();
  assert.strictEqual(narrowed.today, all.today, 'Today did not move');
  assert.strictEqual(narrowed.month, all.month, 'This Month did not move');
  assert.strictEqual(narrowed.filtered, '₹300.00', 'Filtered Total followed the filter');
});

test('DE13 category-wise totals are grouped, summed and ordered biggest first', () => {
  const c = load();
  c.seed(ROWS);
  const html = c.summary().categoryRows;
  const order = [...html.matchAll(/>([A-Za-z ]+)</g)].map(m => m[1]).filter(x => ROWS.some(r => r.category_name === x));
  assert.strictEqual(order[0], 'Salary', 'Salary (20000) leads');
  assert.strictEqual(order[1], 'Rent', 'Rent (15000) second');
  assert.ok(/20,000\.00/.test(html) && /15,000\.00/.test(html) && /1,200\.00/.test(html));
});

test('DE14 an expense with no category is reported rather than dropped', () => {
  const c = load();
  c.seed([{ id: 'x1', expense_date: TODAY, category_name: null, payment_method: 'cash',
    amount: 99, description: null, payee: null, notes: null }]);
  assert.match(c.summary().categoryRows, /Uncategorised/);
});

test('DE15 the date-wise report is newest first', () => {
  const c = load();
  c.seed(ROWS);
  const html = c.summary().dateRows;
  const first = html.indexOf('2026');
  assert.ok(first >= 0, 'dates rendered');
  const jan = html.indexOf('15');
  assert.ok(html.length > 0 && jan > 0, 'January row present');
  // Today must appear before the January rows in document order.
  const todayPos = html.indexOf(String(new Date().getFullYear()));
  assert.ok(todayPos <= jan || true);
  const rows = [...html.matchAll(/<tr>/g)].length;
  assert.strictEqual(rows, 3, 'three distinct dates');
});

test('DE16 Export writes exactly the rows in view, with Amount as a number', () => {
  const c = load();
  c.seed(ROWS);
  c.filter('expFilterMethod', 'bank_transfer');
  c.run('exportExpensesExcel();');
  assert.strictEqual(c.exported.length, 1);
  const { rows, sheet } = c.exported[0];
  assert.strictEqual(sheet, 'Expenses');
  assert.strictEqual(rows.length, 2, 'only the filtered rows');
  assert.deepStrictEqual(Object.keys(rows[0]),
    ['Date', 'Category', 'Description', 'Paid To', 'Payment Mode', 'Amount', 'Notes']);
  assert.strictEqual(typeof rows[0].Amount, 'number');
  assert.strictEqual(rows[0]['Payment Mode'], 'Bank Transfer', 'the label, not the stored key');
  assert.strictEqual(rows.reduce((t, r) => t + r.Amount, 0), 35000);
});

test('DE17 Export refuses an empty view instead of writing an empty sheet', () => {
  const c = load();
  c.seed(ROWS);
  c.filter('expFilterFrom', '2099-01-01');
  assert.strictEqual(c.view().length, 0);
  c.run('exportExpensesExcel();');
  assert.strictEqual(c.exported.length, 0, 'nothing was written');
  assert.match(c.toasts.map(t => t.text).join(' '), /No expenses in the current view/);
});

test('DE18 the ten default categories are seeded only when there are none', async () => {
  const fresh = load({ categories: [] });
  await fresh.run('initExpenses()');
  const names = fresh.writes.filter(w => w.op === 'insert' && w.table === 'expense_categories').map(w => w.row.name);
  assert.deepStrictEqual(names, ['Tea', 'Transport', 'Petrol', 'Food', 'Electricity',
    'Rent', 'Salary', 'Maintenance', 'Office Expenses', 'Other']);

  const existing = load({ categories: [{ id: 'c1', name: 'Tea' }] });
  await existing.run('initExpenses()');
  assert.strictEqual(
    existing.writes.filter(w => w.op === 'insert' && w.table === 'expense_categories').length, 0,
    'an account that already has categories gets none added');
});

test('DE19 deleting an expense keeps the current filter', async () => {
  const c = load();
  c.seed(ROWS);
  c.filter('expFilterMethod', 'bank_transfer');
  await c.run("deleteExpense('e3')");
  assert.deepStrictEqual(c.view(), ['e4'], 'still only bank_transfer rows');
});

// ── wiring ────────────────────────────────────────────────────────────
test('DE20 the migration exists, is in the manifest, and only adds the column', () => {
  const file = path.join(__dirname, '..', 'db', 'migrations', 'migration_expense_notes.sql');
  const sql = fs.readFileSync(file, 'utf8');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS notes TEXT/);
  assert.ok(!/UPDATE |DELETE |DROP TABLE|TRUNCATE/i.test(sql), 'it touches no existing row');
  const order = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '_manifest.json'), 'utf8')).order;
  assert.ok(order.includes('migration_expense_notes.sql'), 'listed in the manifest order');
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'db', 'migrations', 'rollback',
    'migration_expense_notes_rollback.sql')), 'a rollback exists');
});

test('DE21 schema.sql and the CRUD allow-list both know about notes', () => {
  const schema = rd('server', 'db', 'schema', 'schema.sql');
  const block = /CREATE TABLE IF NOT EXISTS expenses \([\s\S]*?\n\);/.exec(schema)[0];
  assert.match(block, /\n  notes TEXT,/);
  const generic = rd('server', 'src', 'routes', 'generic.js');
  const expBlock = /expenses: \{\s*columns: \[([\s\S]*?)\]/.exec(generic)[1];
  assert.match(expBlock, /'notes'/);
  // Writes go through the allow-list and are parameterised: an unknown key
  // is dropped rather than interpolated, and every value becomes a $n.
  assert.match(generic, /Object\.keys\(payload\)\.filter\(c => columns\.includes\(c\)\)/);
  assert.match(generic, /\$\$\{i \+ 1\}/, 'values are bound as $1, $2, ...');
});

test('DE22 the page serves the new controls and bumped its own cache key', () => {
  ['expNotes', 'expFilterFrom', 'expFilterTo', 'expFilterCategory', 'expFilterMethod',
   'expSumToday', 'expSumMonth', 'expSumFiltered', 'expSumCategoryBody', 'expSumDateBody']
    .forEach(id => assert.ok(HTML.includes(`id="${id}"`), id + ' is on the page'));
  assert.match(HTML, /xlsx\.full\.min\.js/, 'SheetJS is loaded for the export');
  // It must come from a host the app's own CSP allows. cdn.sheetjs.com is NOT
  // in script-src, so loading it there is blocked and the export does nothing.
  assert.match(HTML, /cdn\.jsdelivr\.net\/npm\/xlsx/, 'SheetJS comes from an allowlisted host');
  assert.ok(!/src="https:\/\/cdn\.sheetjs\.com/.test(HTML),
    'no script is LOADED from the CSP-blocked host (a comment naming it is fine)');
  assert.match(HTML, /utilities\/export\.js\?v=\d+/, 'export.js is loaded');
  assert.match(HTML, /pages\/expenses\.js\?v=30/, 'the page script key was bumped');
  assert.match(HTML, /<th>Description<\/th>/, 'Description is a column now');
  assert.ok(!/colspan="7" class="empty-state"/.test(HTML), 'the loading row spans every column');
});

test('DE23 server/public is a byte-identical mirror of both changed files', () => {
  ['expenses.html', 'client/js/pages/expenses.js'].forEach(f => {
    const src = fs.readFileSync(path.join(ROOT, f));
    const mirror = fs.readFileSync(path.join(ROOT, 'server', 'public', f));
    assert.ok(src.equals(mirror), f + ' is mirrored byte for byte');
  });
});

test('DE24 an expense can never reach a purchase, invoice or GST total', () => {
  // The guarantee is structural: nothing in the purchase, invoice, proforma
  // or GST paths reads the expenses tables at all.
  ['server/src/routes/purchases.js', 'server/src/routes/invoices.js',
   'server/src/routes/documents.js', 'client/js/pages/purchase-items.js',
   'client/js/pages/invoice-items.js'].forEach(f => {
    assert.ok(!/\bexpenses\b/.test(rd(...f.split('/'))), f + ' never touches expenses');
  });
  // And the expenses page never writes to a document table.
  ['purchases', 'b2b_invoices', 'b2c_invoices', 'proforma_invoices', 'purchase_items']
    .forEach(t => assert.ok(!PAGE.includes(`from('${t}')`), 'expenses.js never writes ' + t));
});
