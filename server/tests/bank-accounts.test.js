// Bank Accounts — the page, the module registration, the migration and the
// shared helpers. Everything about this feature that can be checked without
// a database; the behaviour that needs one is in bank-accounts-api.test.js.
//
// The rules being held here:
//
//   * This system stores WHICH account money left. It never stores a
//     password, a PIN, an OTP or a UPI PIN, in any file, column or form
//     field. BAS3 is a standing check against that, not a one-off.
//   * A full account number is never put in a list or in payment history.
//     Only the last four digits are, through maskAccountNumber().
//   * An account that has been paid from is DEACTIVATED, never deleted:
//     the payments that name it must keep naming it.
//   * The migration only adds. Nothing it does can lose an existing
//     payment, and every new column is nullable so every existing row
//     stays valid exactly as it is.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const exists = (...p) => fs.existsSync(path.join(ROOT, ...p));

const PAGE = rd('bank-accounts.html');
const PAGEJS = rd('client', 'js', 'pages', 'bank-accounts.js');
const PAYMENTSJS = rd('client', 'js', 'pages', 'payments.js');
const LISTJS = rd('client', 'js', 'pages', 'purchase-list.js');
const LISTHTML = rd('purchase-list.html');
const PURCHHTML = rd('purchases.html');
const PURCHJS = rd('client', 'js', 'pages', 'purchase-entry.js');
const MIGRATION = rd('server', 'db', 'migrations', 'migration_bank_accounts.sql');
const SCHEMA = rd('server', 'db', 'schema', 'schema.sql');
const GENERIC = rd('server', 'src', 'routes', 'generic.js');
const MODULES = rd('shared', 'access-modules.js');
const ACCESS = rd('client', 'js', 'core', 'access.js');

const HTML_FILES = fs.readdirSync(ROOT).filter(f => f.endsWith('.html'));

// ══════════════════════════════════════════════════════════════════════
//  The page
// ══════════════════════════════════════════════════════════════════════

test('BAS1 the page exists, is mirrored, and loads what it needs', () => {
  assert.ok(exists('bank-accounts.html'));
  assert.ok(exists('client', 'js', 'pages', 'bank-accounts.js'));
  // The mirror server/public serves is a byte-for-byte copy, which is what
  // build-public.js guarantees and what this re-checks after a hand edit.
  for (const rel of [['bank-accounts.html'], ['client', 'js', 'pages', 'bank-accounts.js']]) {
    const a = fs.readFileSync(path.join(ROOT, ...rel));
    const b = fs.readFileSync(path.join(ROOT, 'server', 'public', ...rel));
    assert.ok(a.equals(b), rel.join('/') + ' and its mirror must be identical');
  }
  // payments.js supplies maskAccountNumber()/bankAccountLabel(), which the
  // list uses; access.js supplies the sidebar link and the module gate.
  const order = ['client/js/core/auth.js', 'shared/access-modules.js', 'client/js/core/access.js',
    'client/js/utilities/utils.js', 'client/js/pages/payments.js', 'client/js/pages/bank-accounts.js'];
  let at = -1;
  for (const src of order) {
    const i = PAGE.indexOf(src);
    assert.ok(i > at, src + ' must be loaded, after what it depends on');
    at = i;
  }
  assert.match(PAGE, /initBankAccounts\);/, 'and the page must start itself');
});

test('BAS2 the form collects what a payment needs to name an account', () => {
  for (const id of ['bankNickname', 'bankName', 'bankHolder', 'bankNumber', 'bankIfsc', 'bankBranch', 'bankActive']) {
    assert.match(PAGE, new RegExp('id="' + id + '"'), 'the form must have ' + id);
  }
  assert.match(PAGE, /id="bankTableBody"/);
  // Activate/deactivate is offered; the destructive action is not the
  // default way to retire an account.
  assert.match(PAGEJS, /function toggleBankAccountActive/);
  assert.match(PAGEJS, /is_active: !active/);
});

test('BAS3 nothing anywhere in this feature stores a credential', () => {
  // A password, PIN, OTP or UPI PIN has no place in a bookkeeping record.
  // Checked across every file the feature touches, not just the form: a
  // column added later would be the way this rule gets broken.
  const BANNED = /\b(password|passwd|pin|otp|cvv|mpin|upi_pin)\b/i;
  // Prose is where this rule is written DOWN, so the comments come out and
  // the code is what gets scanned: to be stored at all, a credential would
  // have to be a form field, a column or a key.
  // Block comments are blanked out rather than removed, so the line
  // numbers an offender is reported at are still the real ones.
  const code = (text) => text
    .replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((line, i) => [i + 1, line])
    .filter(([, line]) => line.trim() && !/^\s*(\/\/|--|\*)/.test(line));
  const schemaTable = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS bank_accounts');
  const files = {
    'bank-accounts.html': PAGE,
    'client/js/pages/bank-accounts.js': PAGEJS,
    'migration_bank_accounts.sql': MIGRATION,
    // The quick-add manager on Purchase Entry is a second place an account
    // is typed in, so it is a second place this rule could be broken.
    'purchases.html': PURCHHTML,
    'client/js/pages/purchase-entry.js': PURCHJS,
    'schema.sql bank_accounts': SCHEMA.slice(schemaTable, SCHEMA.indexOf(');', schemaTable))
  };
  for (const [name, text] of Object.entries(files)) {
    const offenders = code(text).filter(([, line]) => BANNED.test(line));
    assert.deepStrictEqual(offenders, [], name + ' must not store a credential: ' + JSON.stringify(offenders));
  }
  // The stripper above works line by line, so the form's own inputs are
  // listed outright as well — that is where a credential field would be.
  const inputs = (PAGE.match(/<input[^>]*>/g) || []).join(' ');
  assert.strictEqual(BANNED.test(inputs), false, 'no input on the form takes a credential');
});

// ══════════════════════════════════════════════════════════════════════
//  The account number is shown as four digits, never in full
// ══════════════════════════════════════════════════════════════════════

// payments.js's helpers, run for real.
function helpers() {
  const sb = { console, JSON, Math, Date, Object, Array, String, Number, parseFloat, isNaN };
  sb.window = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(PAYMENTSJS, sb, { filename: 'payments.js' });
  return sb;
}

test('BAS4 maskAccountNumber keeps the last four digits and nothing else', () => {
  const sb = helpers();
  const mask = (v) => vm.runInContext('maskAccountNumber(' + JSON.stringify(v) + ')', sb);
  assert.strictEqual(mask('123456789012'), '••9012');
  assert.strictEqual(mask('1234 5678 9012'), '••9012', 'spaces do not change what is shown');
  // A number too short to mask still carries the marker rather than being
  // shown bare: the marker says "this is not the whole number", and a
  // four-character account number is not a real one anyway.
  assert.strictEqual(mask('9012'), '••9012');
  assert.strictEqual(mask(''), '');
  assert.strictEqual(mask(null), '');
  assert.strictEqual(mask('123456789012').includes('12345678'), false, 'the rest is never shown');
});

test('BAS5 a picker names an account by nickname and four digits', () => {
  const sb = helpers();
  const label = (a) => vm.runInContext('bankAccountLabel(' + JSON.stringify(a) + ')', sb);
  assert.strictEqual(label({ nickname: 'SBI Current', account_number: '123456789012', is_active: true }),
    'SBI Current (••9012)');
  // An inactive account says so wherever it still appears — in history, for
  // instance, which keeps naming the account it was paid from.
  assert.strictEqual(label({ nickname: 'Closed', account_number: '555566667777', is_active: false }),
    'Closed (••7777) — inactive');
  assert.strictEqual(label(null), '');
});

test('BAS6 the list and the payment history show the mask, never the number', () => {
  // The rendered row goes through maskAccountNumber(); the raw column is
  // never interpolated into either table.
  const listRow = PAGEJS.slice(PAGEJS.indexOf('tbody.innerHTML = rows.map'), PAGEJS.indexOf('function escBankHtml'));
  assert.match(listRow, /maskAccountNumber\(r\.account_number\)/);
  assert.strictEqual(/\$\{[^}]*\br\.account_number\b[^}]*\}/.test(listRow.replace(/maskAccountNumber\(r\.account_number\)/g, 'MASKED')),
    false, 'the full number must not reach the list');
  // Purchase List's payment history names the account, not its number.
  // The row is built by renderMppHistoryRow() now that a cheque row carries
  // a status and its own actions; the rule it has to keep is unchanged.
  const history = LISTJS.slice(LISTJS.indexOf('function renderMppHistoryRow'),
    LISTJS.indexOf('async function markChequeStatus'));
  assert.ok(history.length > 200, 'the history renderer must be found');
  assert.match(history, /bankAccountLabel\(mppBankAccountById\(p\.bank_account_id\)\)/);
  // And the raw column never reaches the row, by any route.
  assert.strictEqual(/account_number/.test(history), false,
    'an account number must never be rendered into the payment history');
});

// ══════════════════════════════════════════════════════════════════════
//  Deactivate, never delete
// ══════════════════════════════════════════════════════════════════════

test('BAS7 deleting an account is refused while a payment names it', async () => {
  // The page checks the ledger before offering to delete, and a FAILED
  // check deletes nothing — deleting on the strength of a read that did
  // not answer is how an account that IS referenced gets destroyed.
  const del = PAGEJS.slice(PAGEJS.indexOf('async function deleteBankAccount'));
  assert.match(del, /_supabase\.from\('payments'\)\.select\('id'\)\.eq\('bank_account_id', id\)/);
  assert.match(del, /if \(!used\) return;/);
  assert.ok(del.indexOf('if (count)') < del.indexOf("showConfirm("),
    'the refusal comes before the confirmation, so it is never asked');
  assert.match(del, /Deactivate it instead/);

  // And the database refuses it anyway.
  assert.match(MIGRATION, /bank_account_id UUID REFERENCES bank_accounts\(id\) ON DELETE RESTRICT/);
  assert.match(SCHEMA, /bank_account_id UUID REFERENCES bank_accounts\(id\) ON DELETE RESTRICT/);
});

// ══════════════════════════════════════════════════════════════════════
//  The migration only adds
// ══════════════════════════════════════════════════════════════════════

test('BAS8 the migration cannot lose an existing payment', () => {
  // Nothing destructive, at all.
  for (const danger of [/\bDROP\s+TABLE\b/i, /\bDROP\s+COLUMN\b/i, /\bTRUNCATE\b/i,
    /\bDELETE\s+FROM\b/i, /\bUPDATE\s+payments\b/i, /\bALTER\s+COLUMN\b[\s\S]{0,40}\bNOT NULL\b/i]) {
    assert.strictEqual(danger.test(MIGRATION), false, 'the migration must not ' + danger);
  }
  // Every new column is nullable, so every row that already exists stays
  // valid without being touched.
  for (const col of ['bank_account_id', 'client_token', 'client_seq']) {
    const m = new RegExp('ADD COLUMN IF NOT EXISTS ' + col + '[^;]*', 'i').exec(MIGRATION);
    assert.ok(m, col + ' must be added');
    assert.strictEqual(/NOT NULL/i.test(m[0]), false, col + ' must be nullable for existing rows');
    assert.strictEqual(/DEFAULT/i.test(m[0]), false, col + ' must not invent a value for existing rows');
  }
  // Re-runnable: a migration that fails the second time cannot be applied
  // safely to a database whose state is uncertain.
  const statements = MIGRATION.split(';').map(s => s.trim()).filter(s => s && !s.startsWith('--'));
  for (const s of statements) {
    if (/^CREATE TABLE/i.test(s)) assert.match(s, /IF NOT EXISTS/i);
    if (/^CREATE( UNIQUE)? INDEX/i.test(s)) assert.match(s, /IF NOT EXISTS/i);
    if (/^ALTER TABLE/i.test(s)) assert.match(s, /IF NOT EXISTS/i);
  }
});

test('BAS9 the idempotency key is per tenant and per entry', () => {
  // (user_id, client_token, client_seq): the seq is what lets ONE
  // submission hold several payments under one token. Without it, rows 2
  // and 3 of the same batch would collide with row 1.
  const idx = /CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_user_client_token[\s\S]*?;/.exec(MIGRATION);
  assert.ok(idx, 'the unique index must exist');
  assert.match(idx[0], /\(\s*user_id\s*,\s*client_token\s*,\s*client_seq\s*\)/);
  // Partial, so the millions of historical rows with no token do not all
  // collide on (user_id, NULL, NULL) — and so a payment recorded without a
  // token is still allowed.
  assert.match(idx[0], /WHERE client_token IS NOT NULL/i);
  assert.match(SCHEMA, /CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_user_client_token/);

  // A tenant's own nickname is unique; another tenant's is not their
  // business.
  assert.match(MIGRATION, /CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_accounts_user_nickname\s*\n?\s*ON bank_accounts\(user_id, lower\(btrim\(nickname\)\)\)/);
});

test('BAS10 schema.sql declares bank_accounts before payments references it', () => {
  const a = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS bank_accounts');
  const b = SCHEMA.indexOf('CREATE TABLE IF NOT EXISTS payments');
  assert.ok(a > 0 && b > 0, 'both tables must be in schema.sql');
  assert.ok(a < b, 'a fresh database builds in file order, so the referenced table comes first');
  // user_id RESTRICT, like every other tenant table this feature touches:
  // deleting a user must not silently take their bank accounts with it.
  const table = SCHEMA.slice(a, SCHEMA.indexOf(');', a));
  assert.match(table, /user_id UUID REFERENCES users\(id\) ON DELETE RESTRICT NOT NULL/);
  // And the migration is registered, so a fresh deploy runs it.
  const manifest = JSON.parse(rd('server', 'db', 'migrations', '_manifest.json'));
  // _manifest.json IS the execution order, not a filename sort.
  assert.ok(manifest.order.includes('migration_bank_accounts.sql'),
    'the manifest must list the migration, or the runner skips it forever');
  assert.ok(manifest.order.indexOf('migration_bank_accounts.sql')
    > manifest.order.indexOf('migration_cascade_protection.sql'),
    'and it runs after cascade protection, which counts the keys present when it runs');
});

// ══════════════════════════════════════════════════════════════════════
//  The ledger is written by one endpoint only
// ══════════════════════════════════════════════════════════════════════

test('BAS11 generic CRUD can read the ledger but not write it', () => {
  const entry = GENERIC.slice(GENERIC.indexOf('  payments: {'), GENERIC.indexOf('},', GENERIC.indexOf('  payments: {')));
  assert.match(entry, /readOnly: true/, 'writes must go through routes/payments.js');
  assert.match(entry, /'bank_account_id'/, 'while the column is still readable');
  // The accounts themselves are ordinary records, and carry no credential.
  const accounts = GENERIC.slice(GENERIC.indexOf('  bank_accounts: {'), GENERIC.indexOf('},', GENERIC.indexOf('  bank_accounts: {')));
  assert.match(accounts, /'nickname','bank_name','account_holder','account_number'/);
  assert.strictEqual(/password|pin|otp/i.test(accounts), false);
});

test('BAS12 the module gate covers the page and its API', () => {
  // An API path that is not registered is not gated by
  // enforceModuleAccess(), so the path matters as much as the page.
  const settings = MODULES.slice(MODULES.indexOf("{ key: 'settings'"));
  const block = settings.slice(0, settings.indexOf('},') + 1);
  assert.match(block, /adminOnly: true/, 'bank accounts are an admin concern');
  assert.match(block, /'bank-accounts\.html'/);
  assert.match(block, /'\/bank_accounts'/);
  // The sidebar link is injected for every page rather than pasted into 46
  // sidebars, and it is injected BEFORE applySidebar() so the module gate
  // can still hide it.
  assert.match(ACCESS, /href: 'bank-accounts\.html'/);
  // The CALL order, not the declaration order: applySidebar() is declared
  // first and must run second, or the injected link would be the one item
  // no permission could ever hide.
  const calls = ACCESS.slice(ACCESS.indexOf('  addModuleLinks();'));
  assert.match(calls, /^ {2}addModuleLinks\(\);\r?\n {2}applySidebar\(\);/,
    'the link must be injected before the sidebar is filtered');
});

// ══════════════════════════════════════════════════════════════════════
//  One submission, one token
// ══════════════════════════════════════════════════════════════════════

test('BAS13 recordManyPayments posts one submission under one token', () => {
  const body = PAYMENTSJS.slice(PAYMENTSJS.indexOf('async function recordManyPayments'));
  assert.match(body, /\/payments\/\$\{type\}\/\$\{invoiceId\}\/record-many/);
  assert.match(body, /client_token: clientToken \|\| newPaymentToken\(\)/,
    'a submission always carries a token, generated if the caller had none');
  assert.match(body, /entries: list\.map/);
  // An entry with no amount is refused before anything is posted, so a
  // half-filled row cannot become a ₹0 payment in the ledger.
  assert.match(body, /if \(!\(\+list\[i\]\.amount > 0\)\)/);
  // The token is a real UUID, which is what the column and the server's
  // validation both require.
  const sb = helpers();
  sb.window = sb;
  const token = vm.runInContext('newPaymentToken()', sb);
  assert.match(token, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    'a v4 UUID even without crypto.randomUUID');
});

test('BAS14 Purchase List records which account a payment came from', () => {
  assert.match(LISTHTML, /id="mppBankAccount"/, 'the dialog must offer the picker');
  assert.match(LISTHTML, /onchange="onMppMethodChange\(\)"/);
  const submit = LISTJS.slice(LISTJS.indexOf('async function submitPurchPayment'));
  // Both are passed to recordPayment. Asserted as two independent facts
  // rather than as one literal line, because the argument list grew a
  // cheque_number/cheque_date pair and a layout change is not a behaviour
  // change — what matters is that neither the account nor the idempotency
  // token stopped being sent.
  assert.match(submit, /recordPayment\('purchase', mppTarget, user\.id, \{/, 'posts through recordPayment');
  assert.match(submit, /bankAccountId/, 'sends the account');
  assert.match(submit, /clientToken: mppToken\(\)/, 'sends the idempotency token');
  assert.match(submit, /method === 'cash' \? '' :/, 'cash never carries an account');
  assert.match(submit, /if \(method === 'bank_transfer' && !bankAccountId\)/, 'a transfer must name one');
  // Only active accounts are offered, while history can still name an
  // account that has since been deactivated.
  assert.match(LISTJS, /\.filter\(\(a\) => a\.is_active !== false\)/);
  assert.match(LISTJS, /loadAllBankAccounts\(\)/);
});

// ══════════════════════════════════════════════════════════════════════
//  Cache keys
// ══════════════════════════════════════════════════════════════════════

test('BAS15 every page serves the changed assets at their new keys', () => {
  // An asset is cached by its ?v= and only that, so a changed shared file
  // that keeps its key is served stale to everyone who has visited before.
  //
  // These numbers are a FLOOR, not an equality. They record the key each
  // asset had to reach when this change shipped; a later change to the
  // same file must bump it again, and freezing the number here would make
  // that legitimate bump fail in this suite, which is about bank accounts
  // and has no opinion about it. (It did: Phase 2 of the Asset Register
  // took purchase-list.js to v=35 and this test failed on the 34.)
  //
  // What is still exact is the part that actually breaks production: every
  // page must agree with every other page on the key, and the mirror in
  // server/public must serve the same key as the page at the root.
  const expected = {
    'shared/access-modules.js': 5,
    'client/js/core/access.js': 4,
    'client/js/pages/payments.js': 33,
    'client/js/pages/purchase-entry.js': 38,
    'client/js/pages/purchase-list.js': 34,
    'client/js/pages/bank-accounts.js': 1,
    'client/js/pages/purchase-order-entry.js': 2
  };
  const seen = {};
  const atKey = {};
  for (const file of HTML_FILES) {
    const html = rd(file);
    for (const [asset, floor] of Object.entries(expected)) {
      const m = new RegExp(asset.replace(/[.]/g, '\\.') + '\\?v=(\\d+)').exec(html);
      if (!m) continue;
      const key = Number(m[1]);
      seen[asset] = (seen[asset] || 0) + 1;
      assert.ok(key >= floor,
        file + ' must serve ' + asset + ' at v=' + floor + ' or later, not v=' + key);
      // Every page has to agree. One page left on an older key is a browser
      // holding two different copies of the same file.
      if (atKey[asset] === undefined) atKey[asset] = key;
      assert.strictEqual(key, atKey[asset],
        file + ' serves ' + asset + ' at v=' + key + ' while another page serves v=' + atKey[asset]);
      // And the mirror cannot disagree with the page it mirrors.
      const mirror = rd('server', 'public', file);
      assert.ok(mirror.includes(asset + '?v=' + key),
        'server/public/' + file + ' must serve ' + asset + ' at v=' + key + ' too');
    }
  }
  // 44 since the Asset Register added assets.html and asset.html, and the
  // module map had to be re-served for the new module to exist on any page
  // at all. access.js itself did not change, so it keeps its own key.
  assert.strictEqual(seen['shared/access-modules.js'], 44, 'every gated page must get the new module map');
  assert.strictEqual(seen['client/js/core/access.js'], 44);
  // 12 since purchase-order.html started recording advances through the
  // same shared library, and the Cheque Calendar moves cheque statuses
  // through it too.
  assert.strictEqual(seen['client/js/pages/payments.js'], 12);
  assert.strictEqual(seen['client/js/pages/bank-accounts.js'], 1);
});

test('BAS16 every root page is mirrored byte for byte', () => {
  const hash = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const mismatched = [];
  for (const file of HTML_FILES) {
    const a = path.join(ROOT, file);
    const b = path.join(ROOT, 'server', 'public', file);
    if (!fs.existsSync(b) || hash(a) !== hash(b)) mismatched.push(file);
  }
  assert.deepStrictEqual(mismatched, []);
  // And the two client files this feature changed or added.
  for (const rel of [['client', 'js', 'pages', 'payments.js'], ['client', 'js', 'pages', 'purchase-entry.js'],
    ['client', 'js', 'pages', 'purchase-list.js'], ['client', 'js', 'pages', 'bank-accounts.js'],
    ['client', 'js', 'core', 'access.js']]) {
    assert.strictEqual(hash(path.join(ROOT, ...rel)), hash(path.join(ROOT, 'server', 'public', ...rel)),
      rel.join('/') + ' must match its mirror');
  }
  // shared/ has its own destination: the server requires it from
  // server/shared, the browser loads it from /shared.
  assert.strictEqual(hash(path.join(ROOT, 'shared', 'access-modules.js')),
    hash(path.join(ROOT, 'server', 'shared', 'access-modules.js')));
});

// ══════════════════════════════════════════════════════════════════════
//  The page's own logic
// ══════════════════════════════════════════════════════════════════════

// bank-accounts.js renders its table as one HTML string, so the stub only
// has to hold values and that string.
function bankPage({ rows = [], payments = [] } = {}) {
  const els = {};
  const el = (id) => els[id] || (els[id] = {
    id, value: '', innerHTML: '', textContent: '', className: '', disabled: false,
    classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    focus() { this.focused = true; }, scrollIntoView() {}, addEventListener() {}
  });
  const log = { toasts: [], confirms: [], updates: [], inserts: [], deletes: [], errors: [] };
  let confirmAnswer = true;

  const chain = (table) => {
    const q = {
      _table: table, _update: null,
      select() { return q; },
      eq() { return q; },
      order() { return q; },
      insert(payload) { log.inserts.push([table, payload]); return Promise.resolve({ error: null }); },
      update(payload) { q._update = payload; log.updates.push([table, payload]); return q; },
      delete() { log.deletes.push(table); return { eq: () => Promise.resolve({ error: null }) }; },
      then(resolve) { return Promise.resolve({ data: table === 'bank_accounts' ? rows : payments, error: null }).then(resolve); }
    };
    return q;
  };

  const sb = {
    console, JSON, Math, Date, Object, Array, String, Number, Promise, Error, RegExp, parseFloat, isNaN,
    document: {
      getElementById: (id) => (id in els ? els[id] : el(id)),
      querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
      documentElement: { setAttribute() {}, removeAttribute() {} }
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    showToast: (m, t = 'success') => log.toasts.push([t, m]),
    showConfirm: async (m) => { log.confirms.push(m); return confirmAnswer; },
    handleApiError: (e, m) => log.errors.push(m),
    getCurrentUser: async () => ({ id: 'u1' }),
    requireAuth: async () => ({ id: 'u1' }),
    initNavUser() {}, setupLogoutBtn() {}, setupMobileMenu() {}, loadUserProfile: async () => {},
    readAll: async () => (sb.__readFails ? null : [payments]),
    _supabase: { from: (t) => chain(t) }
  };
  sb.window = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(rd('client', 'js', 'utilities', 'utils.js'), sb, { filename: 'utils.js' });
  vm.runInContext(PAYMENTSJS, sb, { filename: 'payments.js' });
  vm.runInContext(PAGEJS, sb, { filename: 'bank-accounts.js' });
  sb.showToast = (m, t = 'success') => log.toasts.push([t, m]);
  sb.showConfirm = async (m) => { log.confirms.push(m); return confirmAnswer; };
  return {
    sb, log, els,
    get: (id) => (id in els ? els[id] : el(id)),
    answer: (v) => { confirmAnswer = v; },
    run: (code) => vm.runInContext(code, sb)
  };
}

test('BAS17 a malformed IFSC is refused, and a blank one is allowed', async () => {
  const p = bankPage();
  const fill = (ifsc) => {
    p.get('bankNickname').value = 'SBI Current';
    p.get('bankName').value = 'State Bank of India';
    p.get('bankHolder').value = 'Bank Scratch Co';
    p.get('bankNumber').value = '1234 5678 9012';
    p.get('bankIfsc').value = ifsc;
    p.get('bankActive').value = '1';
  };

  fill('SBIN123456X');                 // no 0 in the fifth position
  await p.run('saveBankAccount()');
  assert.strictEqual(p.log.inserts.length, 0, 'nothing is saved');
  assert.match(p.log.toasts.slice(-1)[0][1], /not in the expected format/);

  fill('');                            // allowed: a payment does not need it
  await p.run('saveBankAccount()');
  assert.strictEqual(p.log.inserts.length, 1);
  const payload = p.log.inserts[0][1];
  assert.strictEqual(payload.ifsc, '');
  assert.strictEqual(payload.account_number, '123456789012', 'spaces are not part of the number');
  assert.strictEqual(payload.is_active, true);
  assert.strictEqual('password' in payload, false);

  fill('sbin0001234');                 // upper-cased on the way in
  await p.run('saveBankAccount()');
  assert.strictEqual(p.log.inserts[1][1].ifsc, 'SBIN0001234');
});

test('BAS18 the same nickname or number is not saved twice', async () => {
  const p = bankPage({
    rows: [{ id: 'b-1', nickname: 'SBI Current', bank_name: 'SBI', account_number: '123456789012', is_active: true }]
  });
  await p.run('loadBankAccountsList("u1")');

  p.get('bankNickname').value = ' sbi current ';
  p.get('bankName').value = 'SBI';
  p.get('bankHolder').value = 'Me';
  p.get('bankNumber').value = '999988887777';
  await p.run('saveBankAccount()');
  assert.strictEqual(p.log.inserts.length, 0);
  assert.match(p.log.toasts.slice(-1)[0][1], /already have an account nicknamed/);

  p.get('bankNickname').value = 'Second account';
  p.get('bankNumber').value = '1234-5678-9012';          // the same number
  await p.run('saveBankAccount()');
  assert.strictEqual(p.log.inserts.length, 0);
  assert.match(p.log.toasts.slice(-1)[0][1], /already saved as "SBI Current"/);
});

test('BAS19 an account with payments against it is not deleted, and a failed check deletes nothing', async () => {
  const withPayments = bankPage({
    rows: [{ id: 'b-1', nickname: 'SBI Current', bank_name: 'SBI', account_number: '123456789012', is_active: true }],
    payments: [{ id: 'p-1' }, { id: 'p-2' }]
  });
  await withPayments.run('loadBankAccountsList("u1")');
  await withPayments.run('deleteBankAccount("b-1")');
  assert.deepStrictEqual([...withPayments.log.deletes], [], 'nothing was deleted');
  assert.deepStrictEqual([...withPayments.log.confirms], [], 'and it never even asked');
  assert.match(withPayments.log.toasts.slice(-1)[0][1], /2 payments were paid from this account/);

  // A ledger read that FAILED is not "no payments".
  const unreadable = bankPage({
    rows: [{ id: 'b-1', nickname: 'SBI Current', bank_name: 'SBI', account_number: '123456789012', is_active: true }]
  });
  await unreadable.run('loadBankAccountsList("u1")');
  unreadable.sb.__readFails = true;
  await unreadable.run('deleteBankAccount("b-1")');
  assert.deepStrictEqual([...unreadable.log.deletes], []);
  assert.deepStrictEqual([...unreadable.log.confirms], []);

  // An account nothing names can go, once it is confirmed.
  const unused = bankPage({
    rows: [{ id: 'b-2', nickname: 'Typo', bank_name: 'SBI', account_number: '000000000000', is_active: true }]
  });
  await unused.run('loadBankAccountsList("u1")');
  await unused.run('deleteBankAccount("b-2")');
  assert.deepStrictEqual([...unused.log.deletes], ['bank_accounts']);
  assert.match(unused.log.confirms[0], /No payment names it/);
});

test('BAS20 deactivating keeps the account, and says what it does', async () => {
  const p = bankPage({
    rows: [{ id: 'b-1', nickname: 'SBI Current', bank_name: 'SBI', account_number: '123456789012', is_active: true }]
  });
  await p.run('loadBankAccountsList("u1")');
  await p.run('toggleBankAccountActive("b-1")');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(p.log.updates)), [['bank_accounts', { is_active: false }]]);
  assert.deepStrictEqual([...p.log.deletes], [], 'deactivating is not deleting');
  assert.match(p.log.confirms[0], /Every payment already made from it keeps naming it/);
});

test('BAS21 the list shows the mask and the status, and no number', async () => {
  const p = bankPage({
    rows: [
      { id: 'b-1', nickname: 'SBI Current', bank_name: 'State Bank', account_holder: 'Me', account_number: '123456789012', ifsc: 'SBIN0001234', branch: 'Main', is_active: true },
      { id: 'b-2', nickname: 'Closed', bank_name: 'HDFC', account_holder: 'Me', account_number: '555566667777', is_active: false }
    ]
  });
  await p.run('loadBankAccountsList("u1")');
  const html = p.get('bankTableBody').innerHTML;
  assert.match(html, /••9012/);
  assert.match(html, /••7777/);
  assert.strictEqual(html.includes('123456789012'), false, 'the full number is never listed');
  assert.strictEqual(html.includes('555566667777'), false);
  assert.match(html, /badge-green">ACTIVE/);
  assert.match(html, /badge-red">INACTIVE/);
});

// ══════════════════════════════════════════════════════════════════════
//  Reading the accounts: who is refused, and what they are told
// ══════════════════════════════════════════════════════════════════════

// payments.js with a scripted _supabase, so loadAllBankAccounts() runs for
// real against each answer the server can give.
function reader(answer) {
  const log = { toasts: [], reported: [], warned: [], selects: 0 };
  const sb = {
    console: {
      ...console,
      warn: (...a) => log.warned.push(a.join(' ')),
      error: (...a) => log.warned.push(a.join(' '))
    },
    JSON, Math, Date, Object, Array, String, Number, parseFloat, isNaN, Promise,
    showToast: (m, t) => log.toasts.push([t, m]),
    handleApiError: (e, context) => log.reported.push(context),
    readAll: async () => { throw new Error('loadAllBankAccounts must not go through readAll: '
      + 'readAll always reports, and a permission refusal must stay quiet'); },
    _supabase: {
      from: () => ({
        select: () => { log.selects += 1; return Promise.resolve(answer()); }
      })
    }
  };
  sb.window = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(PAYMENTSJS, sb, { filename: 'payments.js' });
  return {
    log,
    load: () => vm.runInContext('loadAllBankAccounts()', sb)
  };
}

// Bank accounts are admin-only. An employee opening New Purchase or the
// Record Payment dialog is refused this read BY DESIGN, on a page that is
// not about bank accounts — so the refusal is recorded in the console and
// nowhere the user can see. A toast there would read as a fault on the page
// in front of them.
for (const code of ['admin_only', 'permission_denied']) {
  test('BAS22 a 403 ' + code + ' on the accounts read is silent for the user', async () => {
    const r = reader(() => ({ error: { status: 403, code, message: 'Only an administrator can use this section.' } }));
    const got = await r.load();
    assert.strictEqual(got, null, 'null, so the caller says "unavailable" rather than "none set up"');
    assert.deepStrictEqual(r.log.toasts, [], 'no toast');
    assert.deepStrictEqual(r.log.reported, [], 'and nothing pushed through handleApiError, which toasts');
    assert.strictEqual(r.log.warned.length, 1, 'recorded in the console exactly once');
    assert.match(r.log.warned[0], new RegExp(code), 'and the console says which refusal it was');
  });
}

test('BAS23 any other failure is still reported', async () => {
  // The quiet path is narrow on purpose: a real fault must not be swallowed
  // with it. 500, 404 and a dropped connection all still reach the user.
  for (const error of [
    { status: 500, code: '', message: 'Something went wrong.' },
    { status: 404, code: 'not_found', message: 'No such thing.' },
    { status: 0, code: 'network', message: 'Could not reach the server.' },
    { status: 403, code: 'token_expired', message: 'Your session has expired.' }
  ]) {
    const r = reader(() => ({ error }));
    const got = await r.load();
    assert.strictEqual(got, null, 'still null — a failed read is never an empty list');
    assert.deepStrictEqual(r.log.reported, ['Could not load your bank accounts'],
      'status ' + error.status + ' ' + error.code + ' must be reported');
  }
});

test('BAS24 a successful read comes back sorted by nickname', async () => {
  const r = reader(() => ({ data: [
    { id: 'b-2', nickname: 'HDFC Current' },
    { id: 'b-1', nickname: 'Axis Savings' },
    { id: 'b-3', nickname: 'SBI Current' }
  ] }));
  const got = await r.load();
  assert.deepStrictEqual(got.map(a => a.nickname),
    ['Axis Savings', 'HDFC Current', 'SBI Current']);
  assert.deepStrictEqual(r.log.toasts, []);
  assert.deepStrictEqual(r.log.reported, []);
});

test('BAS25 a thrown rejection is reported, not left to crash the caller', async () => {
  const r = reader(() => { throw new Error('builder blew up'); });
  const got = await r.load();
  assert.strictEqual(got, null);
  assert.deepStrictEqual(r.log.reported, ['Could not load your bank accounts']);
});

// ══════════════════════════════════════════════════════════════════════
//  The Purchase List caches the accounts, but never caches a failure
// ══════════════════════════════════════════════════════════════════════

// purchase-list.js declares functions and nothing else — no top-level work —
// so it can be evaluated whole and ensureMppBankAccounts() called directly.
function listSandbox(answers) {
  const log = { calls: 0 };
  const sb = {
    console, JSON, Math, Date, Object, Array, String, Number, parseFloat, isNaN, Promise,
    document: { getElementById: () => null, querySelectorAll: () => [] },
    loadAllBankAccounts: async () => {
      const a = answers[Math.min(log.calls, answers.length - 1)];
      log.calls += 1;
      return a;
    }
  };
  sb.window = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(LISTJS, sb, { filename: 'purchase-list.js' });
  return {
    log,
    ensure: () => vm.runInContext('ensureMppBankAccounts()', sb),
    state: () => vm.runInContext(
      'JSON.stringify({ accounts: mppBankAccounts, failed: mppBankAccountsFailed })', sb)
  };
}

test('BAS26 a failed accounts read is retried the next time the dialog opens', async () => {
  // The bug this pins: a failed read caches [], which is TRUTHY, so a cache
  // check on the array alone made one dropped connection permanent for the
  // life of the page — every later open offered "Accounts unavailable"
  // without ever asking again.
  const s = listSandbox([null, [{ id: 'b-1', nickname: 'SBI Current' }]]);

  await s.ensure();
  assert.strictEqual(s.log.calls, 1);
  assert.deepStrictEqual(JSON.parse(s.state()), { accounts: [], failed: true },
    'the failure is remembered as a failure, not as an empty list');

  await s.ensure();
  assert.strictEqual(s.log.calls, 2, 'asked again');
  assert.deepStrictEqual(JSON.parse(s.state()),
    { accounts: [{ id: 'b-1', nickname: 'SBI Current' }], failed: false },
    'and recovers once the read succeeds');

  await s.ensure();
  assert.strictEqual(s.log.calls, 2, 'then stops asking');
});

test('BAS27 a tenant with no accounts is cached, not re-read every time', async () => {
  // The other side of BAS26: an empty list is a real answer. Re-reading it on
  // every open would be a request per dialog for no information.
  const s = listSandbox([[]]);
  await s.ensure();
  await s.ensure();
  await s.ensure();
  assert.strictEqual(s.log.calls, 1, 'read once');
  assert.deepStrictEqual(JSON.parse(s.state()), { accounts: [], failed: false });
});

// ══════════════════════════════════════════════════════════════════════
//  Remove is offered only to someone who may actually use it
// ══════════════════════════════════════════════════════════════════════
//
// The server checks for the `delete` action on Payments by name, because
// enforceModuleAccess derives the action from the HTTP method and POST
// means `create` — and the remove endpoint is a POST for transport only.
// The button has to ask the same question, or an employee granted
// view+create is shown an action that can only ever come back refused.
//
// The button is a courtesy; routes/payments.js is the control. Both are
// tested: BA27 in bank-accounts-api.test.js proves the server refuses the
// call whether or not the button was ever drawn.

// refreshPurchPaymentModal() renders the history, so the real utils.js and
// payments.js are loaded under it — that way the labels, the money
// formatting and the account masking are the ones the page really uses,
// and the assertion about the account number below means something.
function historySandbox(mayDelete, opts) {
  // `isAdmin` drives the cheque Cleared/Bounced actions; `ledger` replaces
  // the two default rows when a test needs cheques in the history.
  const o = opts || {};
  const isAdmin = o.isAdmin === undefined ? true : o.isAdmin;
  const els = {};
  const el = (id) => els[id] || (els[id] = {
    id, value: '', innerHTML: '', textContent: '',
    classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
    addEventListener() {}
  });
  const asked = [];
  const sb = {
    console, JSON, Math, Date, Object, Array, String, Number, Promise, Error, RegExp, parseFloat, isNaN,
    document: {
      getElementById: (id) => el(id),
      querySelector: () => null, querySelectorAll: () => [], addEventListener() {},
      documentElement: { setAttribute() {}, removeAttribute() {} }
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    showToast() {}, handleApiError() {}, getCurrentUser: async () => ({ id: 'u1' }),
    requireAuth: async () => ({ id: 'u1' }),
    initNavUser() {}, setupLogoutBtn() {}, setupMobileMenu() {}, loadUserProfile: async () => {},
    closeMarkPurchPaymentModal() {},
    canAccess: (moduleKey, action) => { asked.push(moduleKey + ':' + action); return mayDelete; },
    isAdminUser: () => isAdmin,
    setChequeStatus: async () => ({ ok: true, changed: true }),
    showConfirm: async () => true,
    loadPurchaseList: async () => {}
  };
  sb.window = sb; sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(rd('client', 'js', 'utilities', 'utils.js'), sb, { filename: 'utils.js' });
  vm.runInContext(PAYMENTSJS, sb, { filename: 'payments.js' });
  vm.runInContext(LISTJS, sb, { filename: 'purchase-list.js' });
  // Overridden after loading, so the ledger is this test's and no request
  // is made: the same way bankPage() replaces showToast above.
  sb.loadPaymentsForInvoice = async () => (o.ledger || [
    { id: 'pay-1', amount: 2000, method: 'cash', payment_date: '2026-12-01', bank_account_id: null },
    { id: 'pay-2', amount: 1500, method: 'bank_transfer', payment_date: '2026-12-02',
      bank_account_id: 'acct-1', reference_number: 'NEFT-9' }
  ]);
  vm.runInContext(
    'mppTarget = "pur-1";'
    + 'purchListAllData = [{ id: "pur-1", total_amount: 5000 }];'
    + 'mppBankAccounts = [{ id: "acct-1", nickname: "HDFC Savings", account_number: "987654321098" }];'
    + 'mppBankAccountsFailed = false;', sb);
  return {
    asked,
    async render() {
      await vm.runInContext('refreshPurchPaymentModal()', sb);
      return {
        html: el('mppHistoryList').innerHTML,
        paid: el('mppPaidSoFar').textContent,
        outstanding: el('mppOutstanding').textContent,
        pending: el('mppPendingCheques').textContent
      };
    }
  };
}

test('BAS28 an employee with view+create is not offered Remove on a payment', async () => {
  const s = historySandbox(false);
  const out = await s.render();

  assert.deepStrictEqual(s.asked, ['payments:delete'],
    'the question asked is the one the server asks');
  assert.strictEqual(/removePurchPayment/.test(out.html), false,
    'no remove handler is wired up anywhere in the history');
  assert.strictEqual(/purch-pay-remove/.test(out.html), false, 'and no remove button is drawn');

  // Everything else about the dialog is unchanged — hiding one action must
  // not cost the employee the history itself, which they may read.
  assert.ok(/HDFC Savings/.test(out.html), 'the transfer still names its account');
  assert.ok(/NEFT-9/.test(out.html), 'and its reference');
  assert.ok(/2,000/.test(out.html) && /1,500/.test(out.html), 'both amounts are listed');
  assert.strictEqual(out.paid, '₹3,500.00');
  assert.strictEqual(out.outstanding, '₹1,500.00');
  assert.strictEqual(out.html.includes('987654321098'), false,
    'and no full account number is in the history');
});

test('BAS29 an employee granted delete IS offered Remove, once per payment', async () => {
  const s = historySandbox(true);
  const out = await s.render();

  assert.deepStrictEqual(s.asked, ['payments:delete']);
  assert.strictEqual((out.html.match(/purch-pay-remove/g) || []).length, 2,
    'one button per payment, both of them');
  assert.ok(/removePurchPayment\('pay-1'\)/.test(out.html), 'wired to the first payment');
  assert.ok(/removePurchPayment\('pay-2'\)/.test(out.html), 'and to the second');
  assert.strictEqual(out.paid, '₹3,500.00', 'the totals are the same either way');
  assert.strictEqual(out.outstanding, '₹1,500.00');
});



// ══════════════════════════════════════════════════════════════════════
//  Cheque tracking
//
//  A cheque is a promise, not a receipt. The rules being held here:
//
//    * Number, date and issuing account are mandatory for a NEW cheque,
//      at the API and in the database, and the UI asks for all three.
//    * Only a CLEARED cheque counts towards amount_paid. Pending and
//      bounced count towards nothing.
//    * Pending still counts against the total for the purpose of refusing
//      further commitment, or excluding it would let a purchase be paid
//      twice over.
//    * A cheque recorded BEFORE this feature keeps its history untouched
//      and reads as cleared, so no existing balance moves.
//    * Only an Admin moves a cheque's status, and bounced is terminal.
// ══════════════════════════════════════════════════════════════════════

const CHEQUEMIG = rd('server', 'db', 'migrations', 'migration_cheque_tracking.sql');
const CHEQUEUTIL = rd('server', 'src', 'utils', 'chequeStatus.js');
const PAYROUTE = rd('server', 'src', 'routes', 'payments.js');
const REPORTS = rd('server', 'src', 'routes', 'reports.js');

test('CHQ1 the migration only adds, and every new column is nullable', () => {
  // Five columns, each added with IF NOT EXISTS, none with NOT NULL and
  // none with a DEFAULT: in PostgreSQL that is a catalogue-only change, so
  // no row is rewritten and no recorded balance can move.
  for (const col of ['cheque_number', 'cheque_date', 'cheque_status',
    'cheque_status_at', 'cheque_status_by']) {
    const re = new RegExp('ADD COLUMN IF NOT EXISTS\\s+' + col + '\\s+\\w+', 'i');
    assert.match(CHEQUEMIG, re, col + ' must be added guarded');
  }
  assert.strictEqual(/ADD COLUMN[^;]*NOT NULL/i.test(CHEQUEMIG), false,
    'a NOT NULL column would reject every existing row');
  assert.strictEqual(/ADD COLUMN[^;]*DEFAULT/i.test(CHEQUEMIG), false,
    'a DEFAULT would write a value into rows that predate the feature');
  // Nothing is updated, deleted or dropped.
  for (const verb of ['UPDATE payments', 'DELETE FROM', 'DROP TABLE', 'DROP COLUMN', 'TRUNCATE']) {
    assert.strictEqual(CHEQUEMIG.toUpperCase().includes(verb.toUpperCase()), false,
      'the migration must not ' + verb);
  }
});

test('CHQ2 the migration proves the data fits before adding a constraint', () => {
  // The pre-flight is a real count over real rows. An earlier draft of this
  // carried `AND false` in one of its predicates, which made that clause
  // unreachable and the check decorative.
  assert.strictEqual(/AND\s+false/i.test(CHEQUEMIG), false,
    'no unreachable predicate may be left in the check');
  const check = CHEQUEMIG.slice(CHEQUEMIG.indexOf('prove the data fits'),
    CHEQUEMIG.indexOf('constraints ----', CHEQUEMIG.indexOf('prove the data fits')));
  assert.ok(check.length > 300, 'the pre-flight block must be present');
  assert.match(check, /FROM payments/, 'it must actually read the table');
  assert.match(check, /RAISE EXCEPTION/, 'and refuse rather than force the constraint');
  // One counter per constraint that follows.
  for (const frag of ['cheque_status NOT IN', "method <> 'cheque'", 'cheque_number IS NOT NULL']) {
    assert.ok(check.includes(frag), 'the check must cover: ' + frag);
  }
});

test('CHQ3 the constraints exempt the rows that predate the feature', () => {
  // A legacy cheque has NULL in all five columns and a NULL cheque_number,
  // so each predicate is true of it without anything being invented.
  assert.match(CHEQUEMIG, /payments_cheque_status_values[\s\S]{0,220}cheque_status IS NULL OR/);
  assert.match(CHEQUEMIG, /payments_cheque_fields_need_cheque[\s\S]{0,320}method = 'cheque'\s*\n\s*OR/);
  assert.match(CHEQUEMIG, /payments_cheque_complete[\s\S]{0,260}cheque_number IS NULL\s*\n\s*OR/);
  // And schema.sql declares the same three, so a fresh database is identical
  // to a migrated one.
  for (const name of ['payments_cheque_status_values',
    'payments_cheque_fields_need_cheque', 'payments_cheque_complete']) {
    assert.ok(SCHEMA.includes(name), 'schema.sql must declare ' + name);
  }
  for (const col of ['cheque_number', 'cheque_date', 'cheque_status',
    'cheque_status_at', 'cheque_status_by']) {
    assert.ok(SCHEMA.includes(col), 'schema.sql must declare ' + col);
  }
});

test('CHQ4 the migration adds no foreign key to users(id)', () => {
  // migration_cascade_protection and migration_receipt_voucher_items both
  // assert over the FK graph pointing at users(id) -- by count and by delete
  // action. A 51st edge, even a harmless SET NULL one, would perturb gates
  // this migration has no business touching.
  assert.strictEqual(/REFERENCES\s+users/i.test(CHEQUEMIG), false,
    'cheque_status_by must stay a plain UUID');
  assert.match(CHEQUEMIG, /cheque_status_by\s+UUID\s*;/, 'declared with no FK clause');
  // Listed, and after bank_accounts. Deliberately NOT "listed last": that
  // was true the day this was written and says nothing about correctness,
  // so every later migration would fail a test about cheques.
  const order = JSON.parse(rd('server', 'db', 'migrations', '_manifest.json')).order;
  assert.ok(order.includes('migration_cheque_tracking.sql'), 'listed at all');
  assert.ok(order.indexOf('migration_bank_accounts.sql') < order.indexOf('migration_cheque_tracking.sql'),
    'it depends on payments.bank_account_id, so it cannot come first');
  assert.ok(order.indexOf('migration_receipt_voucher_items.sql') < order.indexOf('migration_bank_accounts.sql'),
    'and #46 asserts exactly 49 RESTRICT keys, which #49 turns into 50');
});

test('CHQ5 one definition of what counts as money, shared by both summers', () => {
  // The router computes amount_paid; reports.js re-sums the ledger and
  // reports whether the two agree. Two definitions would make that drift
  // alarm fire on every document holding a pending cheque.
  assert.match(CHEQUEUTIL, /COALESCE\(cheque_status, 'cleared'\)/,
    'NULL reads as cleared, which is what preserves legacy rows');
  assert.match(CHEQUEUTIL, /COUNTS_AS_PAID\s*=/);
  assert.match(CHEQUEUTIL, /COUNTS_AS_PENDING\s*=/);
  assert.match(PAYROUTE, /require\('\.\.\/utils\/chequeStatus'\)/);
  assert.match(REPORTS, /require\('\.\.\/utils\/chequeStatus'\)/);
  // Nobody sums the ledger unfiltered any more.
  for (const [name, src] of [['payments.js', PAYROUTE], ['reports.js', REPORTS]]) {
    const bare = /SUM\((?:pm\.|pay\.)?amount\)(?!\s*FILTER)/.exec(src);
    assert.strictEqual(bare, null,
      name + ' must not sum the ledger without the cleared filter' + (bare ? ': ' + bare[0] : ''));
  }
});

test('CHQ6 a new cheque must name its number, date and account', () => {
  const norm = PAYROUTE.slice(PAYROUTE.indexOf('function normaliseEntry'),
    PAYROUTE.indexOf('async function assertBankAccountsUsable'));
  assert.match(norm, /Enter the cheque number\./);
  assert.match(norm, /Give the cheque date as YYYY-MM-DD\./);
  // And a new cheque is always pending: the client cannot declare one cleared.
  assert.match(norm, /chequeStatus = 'pending'/);
  assert.strictEqual(/raw\.cheque_status/.test(norm), false,
    'a status sent in the body must be ignored, not honoured');
  // The account is required through the same set bank_transfer uses.
  assert.match(PAYROUTE, /BANK_ACCOUNT_REQUIRED = new Set\(\['bank_transfer', 'cheque'\]\)/);
  // Cheque detail on a non-cheque payment is refused rather than dropped.
  assert.match(norm, /belong to a cheque payment/);
});

test('CHQ7 cheque number and date are part of the idempotency fingerprint', () => {
  // Two cheques for the same amount, date and account differing only in
  // number -- paying a supplier in instalments -- fingerprinted identically
  // without this, so the second read as a replay of the first and one of the
  // two silently never reached the books.
  const fp = PAYROUTE.slice(PAYROUTE.indexOf('function fingerprint'),
    PAYROUTE.indexOf('async function resolveIdempotency'));
  assert.match(fp, /e\.cheque_number/);
  assert.match(fp, /e\.cheque_date/);
  // And the replay lookup reads them back, or the comparison is against
  // undefined on one side.
  const resolve = PAYROUTE.slice(PAYROUTE.indexOf('async function resolveIdempotency'),
    PAYROUTE.indexOf('function readToken'));
  assert.match(resolve, /cheque_number/);
  assert.match(resolve, /to_char\(cheque_date, 'YYYY-MM-DD'\)/,
    'compared as a string, like payment_date');
  assert.match(resolve, /cheque_number: r\.cheque_number/);
});

test('CHQ8 the over-commitment guard counts pending cheques', () => {
  const write = PAYROUTE.slice(PAYROUTE.indexOf('async function writeSubmission'),
    PAYROUTE.indexOf("router.post('/:type/:invoiceId/record'"));
  assert.match(write, /ledgerTotals\(client, ownerId, type, invoiceId\)/);
  assert.match(write, /total - cleared - pending/,
    'cleared alone would let a pending cheque be paid over');
  // Inside the lock, and the lock is still taken first.
  assert.ok(write.indexOf('lockHeader(') < write.indexOf('ledgerTotals('),
    'the lock must come before the ledger is read');
  assert.ok(write.indexOf('ledgerTotals(') < write.indexOf('INSERT INTO payments'),
    'and the guard before the write');
});

test('CHQ9 only an Admin moves a cheque status, and bounced is terminal', () => {
  const route = PAYROUTE.slice(PAYROUTE.indexOf("router.post('/:type/:invoiceId/:paymentId/cheque-status'"),
    PAYROUTE.indexOf("router.post('/:type/:invoiceId/:paymentId/delete'"));
  assert.ok(route.length > 500, 'the endpoint must exist');
  assert.match(route, /if \(!req\.isAdmin\)/, 'Admin only, checked by name');
  assert.match(route, /403/);
  // Same lock and same recompute as every other write, or clearing a cheque
  // races with a payment against the same purchase.
  assert.match(route, /lockHeader\(client, ownerId, type, invoiceId\)/);
  assert.match(route, /FOR UPDATE/, 'the payment row is locked too');
  assert.match(route, /recomputeAndApply\(client, ownerId, type, invoiceId\)/);
  // Transitions come from the shared table, and bounced leads nowhere.
  assert.match(CHEQUEUTIL, /pending: new Set\(\['cleared', 'bounced'\]\)/);
  assert.match(CHEQUEUTIL, /cleared: new Set\(\['bounced'\]\)/);
  assert.match(CHEQUEUTIL, /bounced: new Set\(\)/);
  // Nothing but the status moves.
  assert.strictEqual(/SET[^;]*\bamount\s*=/.test(route), false, 'the amount must be immutable');
  assert.strictEqual(/SET[^;]*bank_account_id\s*=/.test(route), false, 'and the account');
  assert.strictEqual(/SET[^;]*cheque_number\s*=/.test(route), false, 'and the number');
});

test('CHQ10 the payment history can read the cheque columns', () => {
  // A column missing from the generic router's list simply does not reach
  // the browser, so the register would show a cheque with no number or
  // status. Still readOnly: the status moves through the bespoke endpoint.
  const entry = GENERIC.slice(GENERIC.indexOf('  payments: {'), GENERIC.indexOf('  payments: {') + 900);
  assert.match(entry, /readOnly: true/);
  for (const col of ['cheque_number', 'cheque_date', 'cheque_status', 'cheque_status_at']) {
    assert.ok(entry.includes("'" + col + "'"), 'the history must be able to read ' + col);
  }
});

test('CHQ11 the UI asks for all three cheque fields and shows the status', () => {
  // The standalone dialog.
  assert.match(LISTHTML, /id="mppChequeNumber"/);
  assert.match(LISTHTML, /id="mppChequeDate"/);
  assert.match(LISTHTML, /id="mppChequeFields"[\s\S]{0,40}|class="form-group mppChequeFields d-none"/);
  const submit = LISTJS.slice(LISTJS.indexOf('async function submitPurchPayment'));
  assert.match(submit, /Enter the cheque number\./);
  assert.match(submit, /Enter the date written on the cheque\./);
  assert.match(submit, /Choose the bank account this cheque is drawn on\./);
  assert.match(submit, /chequeNumber, chequeDate/, 'and both are sent');
  // The multi-row grid on Purchase Entry.
  const ENTRYJS = rd('client', 'js', 'pages', 'purchase-entry.js');
  const ENTRYHTML = rd('purchases.html');
  assert.match(ENTRYHTML, /Cheque No\. \/ Date/, 'the grid needs a column for it');
  assert.match(ENTRYJS, /purch-pay-cheque-no/);
  assert.match(ENTRYJS, /purch-pay-cheque-date/);
  assert.match(ENTRYJS, /enter the cheque number\./);
  assert.match(ENTRYJS, /a cheque must name the bank account it is drawn on\./);
  assert.match(ENTRYJS, /chequeNumber,\s*\n\s*chequeDate,/, 'and both reach the entry list');
  // Labels and badges exist for all three states.
  assert.match(PAYMENTSJS, /CHEQUE_STATUS_LABELS = \{ pending: 'PENDING', cleared: 'CLEARED', bounced: 'BOUNCED' \}/);
  assert.match(PAYMENTSJS, /function paymentCountsAsPaid/);
});

test('CHQ12 a pending cheque is not counted as paid in the dialog', async () => {
  const s = historySandbox(true, {
    ledger: [
      { id: 'p1', amount: 2000, method: 'cash', payment_date: '2026-12-01', bank_account_id: null },
      { id: 'p2', amount: 1500, method: 'cheque', payment_date: '2026-12-02',
        bank_account_id: 'acct-1', cheque_number: 'CHQ-77', cheque_date: '2026-12-10',
        cheque_status: 'pending' }
    ]
  });
  const out = await s.render();

  // ₹2,000 cash is money. The ₹1,500 cheque is not, yet.
  assert.strictEqual(out.paid, '₹2,000.00', 'a pending cheque must not raise Paid So Far');
  assert.strictEqual(out.outstanding, '₹3,000.00');
  assert.strictEqual(out.pending, '₹1,500.00', 'it is reported separately instead');

  // The row still says everything about the cheque.
  assert.ok(/CHQ-77/.test(out.html), 'the number is shown');
  assert.ok(/PENDING/.test(out.html), 'and the status');
  assert.ok(/HDFC Savings/.test(out.html), 'and the account it is drawn on');
  assert.strictEqual(out.html.includes('987654321098'), false, 'but never the account number');
});

test('CHQ13 a bounced cheque counts towards nothing', async () => {
  const s = historySandbox(true, {
    ledger: [
      { id: 'p1', amount: 5000, method: 'cheque', payment_date: '2026-12-01',
        bank_account_id: 'acct-1', cheque_number: 'CHQ-1', cheque_date: '2026-12-01',
        cheque_status: 'bounced' }
    ]
  });
  const out = await s.render();
  assert.strictEqual(out.paid, '₹0.00', 'money that did not arrive is not paid');
  assert.strictEqual(out.outstanding, '₹5,000.00', 'the debt is live again');
  assert.strictEqual(out.pending, '₹0.00', 'and it is not pending either');
  assert.ok(/BOUNCED/.test(out.html));
});

test('CHQ14 a cheque from before the feature still counts as paid', async () => {
  // No number, no date, no status -- the shape of every cheque already on
  // the books. It counted as paid yesterday and must count as paid today,
  // and nothing about it may be invented to fill the gaps.
  const s = historySandbox(true, {
    ledger: [
      { id: 'legacy', amount: 4000, method: 'cheque', payment_date: '2026-06-01',
        bank_account_id: null, reference_number: '440123', cheque_number: null,
        cheque_date: null, cheque_status: null }
    ]
  });
  const out = await s.render();
  assert.strictEqual(out.paid, '₹4,000.00', 'a legacy cheque reads as cleared');
  assert.strictEqual(out.outstanding, '₹1,000.00');
  assert.strictEqual(out.pending, '₹0.00');
  assert.ok(/CLEARED/.test(out.html), 'and is labelled as such');
  assert.ok(/440123/.test(out.html), 'its reference is still shown, where its number used to live');
  assert.strictEqual(/Cheque no\./.test(out.html), false,
    'no cheque number is displayed for a row that has none');
});

test('CHQ15 only an Admin is offered Cleared and Bounced', async () => {
  const ledger = [
    { id: 'p1', amount: 1000, method: 'cheque', payment_date: '2026-12-01',
      bank_account_id: 'acct-1', cheque_number: 'A1', cheque_date: '2026-12-01',
      cheque_status: 'pending' },
    { id: 'p2', amount: 1000, method: 'cheque', payment_date: '2026-12-02',
      bank_account_id: 'acct-1', cheque_number: 'A2', cheque_date: '2026-12-02',
      cheque_status: 'cleared' },
    { id: 'p3', amount: 1000, method: 'cheque', payment_date: '2026-12-03',
      bank_account_id: 'acct-1', cheque_number: 'A3', cheque_date: '2026-12-03',
      cheque_status: 'bounced' }
  ];

  const admin = await historySandbox(true, { isAdmin: true, ledger }).render();
  // Pending may clear or bounce; cleared may still be returned by the bank;
  // bounced is final and is re-presented as a new entry.
  assert.strictEqual((admin.html.match(/purch-cheque-clear/g) || []).length, 1,
    'only the pending cheque may be cleared');
  assert.strictEqual((admin.html.match(/purch-cheque-bounce/g) || []).length, 2,
    'the pending and the cleared one may be bounced, the bounced one may not');
  assert.ok(/markChequeStatus\('p1', 'cleared'\)/.test(admin.html));
  assert.ok(/markChequeStatus\('p3'/.test(admin.html) === false,
    'a bounced cheque is offered no transition at all');

  const employee = await historySandbox(true, { isAdmin: false, ledger }).render();
  assert.strictEqual(/purch-cheque-clear/.test(employee.html), false,
    'an employee is not offered Cleared');
  assert.strictEqual(/purch-cheque-bounce/.test(employee.html), false, 'nor Bounced');
  assert.strictEqual(/markChequeStatus/.test(employee.html), false, 'nor any handler');
  // But they still read the register, statuses included.
  assert.ok(/PENDING/.test(employee.html) && /CLEARED/.test(employee.html)
    && /BOUNCED/.test(employee.html), 'the history itself is not taken away');
});

// ══════════════════════════════════════════════════════════════════════
//  The quick-add manager on Purchase Entry
// ══════════════════════════════════════════════════════════════════════
//
// The Bank Account picker is useless until an account exists, and the only
// place to create one was bank-accounts.html. Walking someone there in the
// middle of entering a purchase loses the purchase. So the add/edit form is
// offered in a modal, from a gear beside "Payment to Vendor" — the same
// affordance Expenses gives for categories.
//
// What these hold: the link is not shown to someone whose Save could only
// 403, the modal does not quietly become a second place to delete, and a
// convenience never silently repoints an account somebody already chose.

test('BAS30 the gear is offered beside the payment rows, and opens the manager', () => {
  assert.ok(/id="purchManageBankLink"/.test(PURCHHTML), 'the link exists');
  assert.ok(/Manage Bank Accounts/.test(PURCHHTML), 'and says what it does');
  assert.ok(/onclick="openPurchBankManager\(\)"/.test(PURCHHTML), 'and opens the manager');

  // The form is NOT in the page any more. payments.js builds it, so the
  // sales screens and this one cannot drift apart on what a valid account
  // is — which is exactly what two copies of it had started to do.
  assert.ok(/function _buildBankQuickAddModal\(\)/.test(PAYMENTSJS),
    'the shared library builds the form');
  assert.strictEqual(/id="purchBankModal"/.test(PURCHHTML), false,
    'purchases.html must not carry a second copy of the form');
  assert.strictEqual(/id="pbNickname"/.test(PURCHHTML), false,
    'nor its fields');

  // The old hint used to navigate to bank-accounts.html, which threw away a
  // half-entered purchase. It opens the manager instead, keeping a real href
  // so it still works if the script has not loaded.
  const hint = /id="purchPaymentBankHint"[\s\S]{0,400}?<\/p>/.exec(PURCHHTML);
  assert.ok(hint, 'the hint is still there');
  assert.ok(/openPurchBankManager\(\); return false;/.test(hint[0]),
    'the hint opens the manager rather than navigating away');
  assert.ok(/href="bank-accounts\.html"/.test(hint[0]),
    'but keeps a working href for a page whose script failed');

  // Mirror cannot disagree with the page.
  const mirror = rd('server', 'public', 'purchases.html');
  assert.ok(mirror.includes('id="purchManageBankLink"'), 'the mirror has it too');
  assert.strictEqual(/id="purchBankModal"/.test(mirror), false, 'in the mirror too');
});

test('BAS31 the gear is hidden from an employee, whose Save could only 403', () => {
  // /bank_accounts belongs to the adminOnly settings module; an employee
  // with Payments is granted the read and nothing else. Offering them a
  // form that cannot save is worse than offering nothing.
  assert.ok(/id="purchManageBankLink"[^>]*class="[^"]*\bd-none\b/.test(PURCHHTML)
         || /class="[^"]*\bd-none\b[^"]*"[^>]*id="purchManageBankLink"/.test(PURCHHTML),
    'it starts hidden, so a page whose script fails shows nothing rather than a dead link');
  // One toggle, in the shared library, called by name from each screen.
  assert.ok(/function initManageBankLink\(linkId\)/.test(PAYMENTSJS));
  assert.ok(/link\.classList\.toggle\('d-none', !isAdmin\)/.test(PAYMENTSJS),
    'shown only to an owner');
  assert.ok(/initManageBankLink\('purchManageBankLink'\)/.test(PURCHJS),
    'and the purchase screen calls it');
  // Opening it by any other route is refused too, not just hidden.
  const open = /function openBankQuickAdd\(onSaved\)[\s\S]*?\n}/.exec(PAYMENTSJS);
  assert.ok(open, 'the opener exists');
  assert.ok(/if \(!isAdmin\)/.test(open[0]) && /return;/.test(open[0]),
    'the opener refuses a non-admin, so hiding the link is not the only guard');
});

test('BAS32 the quick manager adds and edits, and does not delete', () => {
  // Deactivating and deleting change what payment history can name. A modal
  // opened to unblock one payment is the wrong place to invite either.
  assert.ok(/async function saveBankQuickAdd\(\)/.test(PAYMENTSJS));
  assert.ok(/function editBankQuickAdd\(/.test(PAYMENTSJS));
  assert.strictEqual(/function deleteBankQuickAdd/.test(PAYMENTSJS), false,
    'no delete in the modal');
  assert.strictEqual(/toggleBankQuickAddActive/.test(PAYMENTSJS), false,
    'no deactivate in the modal');
  assert.strictEqual(/\.delete\(\)/.test(PAYMENTSJS), false,
    'and nothing in the shared library deletes an account');
  assert.ok(/bank-accounts\.html/.test(PURCHHTML),
    'the full page is still reachable for both');
});

test('BAS33 the same guards as the full page, so one account is not entered twice', () => {
  const save = /async function saveBankQuickAdd\(\)[\s\S]*?\n}/.exec(PAYMENTSJS)[0];
  assert.ok(/if \(!nickname\)/.test(save), 'nickname required');
  assert.ok(/if \(!bankName\)/.test(save), 'bank name required');
  assert.ok(/if \(!holder\)/.test(save), 'holder required');
  assert.ok(/if \(!number\)/.test(save), 'number required');
  assert.ok(/BANK_IFSC_RE\.test\(ifsc\)/.test(save), 'IFSC format checked when given');
  assert.ok(/already have an account nicknamed/.test(save),
    'a duplicate nickname is named, not left to the constraint');
  assert.ok(/Account number already saved as/.test(save),
    'and so is a duplicate number');
  // The same normalisation as bank-accounts.js, or the duplicate checks
  // above would not bite on the same account typed with spaces.
  assert.strictEqual(
    /function normaliseBankAccountNumber\(v\) \{ return String\(v \|\| ''\)\.replace\(\/\[\\s-\]\+\/g, ''\); \}/.test(PAYMENTSJS),
    true, 'byte for byte the rule the full page uses');
});

test('BAS34 a new account fills only the rows that have none', () => {
  // A convenience, not a correction. Silently repointing an account someone
  // already chose would be a bookkeeping error dressed up as help.
  const fill = /function selectPurchBankWhereEmpty\([\s\S]*?\n}/.exec(PURCHJS);
  assert.ok(fill, 'the helper exists');
  assert.ok(/if \(!sel \|\| sel\.value \|\| method === 'cash'\) return;/.test(fill[0]),
    'a row that already names an account, or is cash, is left alone');
  // The shared form hands the new account back through a callback; only an
  // add passes one, so an edit fills nothing in.
  const open = /function openPurchBankManager\(\)[\s\S]*?\n}\n/.exec(PURCHJS);
  assert.ok(open, 'the purchase screen wires the callback');
  assert.ok(/if \(added\) selectPurchBankWhereEmpty\(added\.id\)/.test(open[0]),
    'only a newly added account is filled in anywhere');
  assert.ok(/await loadPurchBankAccounts\(\)/.test(open[0]),
    'every picker is refilled, so the new account is selectable without a reload');
  const save = /async function saveBankQuickAdd\(\)[\s\S]*?\n}/.exec(PAYMENTSJS)[0];
  assert.ok(/const added = wasEdit \? null :/.test(save),
    'the library passes an account only on an add');
});

// ══════════════════════════════════════════════════════════════════════
//  One form, one toggle, one filler
// ══════════════════════════════════════════════════════════════════════
//
// The purchase screen used to carry its own copy of all three. Two copies
// of a validation rule is two answers to "is this account valid", and the
// copy nobody is looking at is the one that goes stale. These hold the
// dedup in place so a fourth payment screen reuses it instead of cloning
// it again.

test('BAS35 there is exactly one bank quick-add form in the client', () => {
  const PAGES = ['client/js/pages/payments.js', 'client/js/pages/purchase-entry.js',
    'client/js/pages/purchase-order-entry.js', 'client/js/pages/invoice-entry.js',
    'client/js/pages/invoice-list.js', 'client/js/pages/bank-accounts.js'];
  const builders = PAGES.filter(f => /bqNickname|pbNickname/.test(rd(...f.split('/'))));
  assert.deepStrictEqual(builders, ['client/js/pages/payments.js'],
    'only the shared library may build the quick-add form');

  // And no page carries its markup either — payments.js injects it.
  const html = fs.readdirSync(ROOT).filter(f => f.endsWith('.html'));
  const carriers = html.filter(f => /id="(bq|pb)Nickname"/.test(rd(f)));
  assert.deepStrictEqual(carriers, [], 'no page may paste the form into its own markup');
});

test('BAS36 one admin-link toggle and one select filler, both shared', () => {
  const SCREENS = ['client/js/pages/purchase-entry.js', 'client/js/pages/invoice-entry.js',
    'client/js/pages/invoice-list.js'];
  SCREENS.forEach((f) => {
    const src = rd(...f.split('/'));
    assert.strictEqual(/classList\.toggle\('d-none', !isAdmin\)/.test(src), false,
      f + ' still has its own copy of the admin check');
    assert.ok(/initManageBankLink\(/.test(src), f + ' must call the shared toggle');
  });
  // The filler too: one place builds the <option> list, so a nickname with
  // a quote in it cannot break one screen and not another.
  assert.ok(/function fillBankAccountSelect\(sel, accounts, failed, selectedId\)/.test(PAYMENTSJS));
  assert.strictEqual(/function fillPurchBankSelect/.test(PURCHJS), false,
    'the purchase copy of the filler is gone');
  assert.ok(/fillBankAccountSelect\(sel, purchBankAccounts, purchBankAccountsFailed/.test(PURCHJS),
    'and the purchase rows go through the shared one');
});
