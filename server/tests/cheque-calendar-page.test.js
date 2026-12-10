// The Cheque Calendar page: that it exists, is reachable, is permissioned,
// and says what the server says.
//
// A calendar is a page people trust at a glance, so the risks here are not
// the usual CRUD ones. They are: a cheque drawn on the wrong day (the date
// that matters is cheque_date, not the day it changed hands); a failed read
// drawn as a quiet empty month, which reads as "nothing due" and is the one
// wrong answer an owner would act on; a Clear/Bounce button offered for a
// move the server will refuse; and a page added to the sidebar but not to
// the permission registry, which is how a report ends up visible to an
// employee who may not see it.
//
// Static tests. The API behaviour is covered by cheque-calendar-api.test.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

const PAGE = rd('cheque-calendar.html');
const MIRROR = rd('server', 'public', 'cheque-calendar.html');
const JS = rd('client', 'js', 'pages', 'cheque-calendar.js');
const JS_MIRROR = rd('server', 'public', 'client', 'js', 'pages', 'cheque-calendar.js');
const REPORTS = rd('server', 'src', 'routes', 'reports.js');
const MODULES = rd('shared', 'access-modules.js');
const MODULES_SERVER = rd('server', 'shared', 'access-modules.js');

// Every page that carries the application's sidebar.
function sidebarPages(dir) {
  const base = path.join(ROOT, dir);
  return fs.readdirSync(base)
    .filter(f => f.endsWith('.html'))
    .filter(f => rd(dir, f).includes('class="sidebar-menu"'));
}

test('CCP1 the page and its script exist, and server/public is a byte mirror', () => {
  assert.equal(PAGE, MIRROR, 'cheque-calendar.html differs from its server/public copy');
  assert.equal(JS, JS_MIRROR, 'cheque-calendar.js differs from its server/public copy');
});

test('CCP2 it loads the shared payments library, at the key the library is served under', () => {
  // The Clear / Bounce buttons call setChequeStatus() and the badges come
  // from CHEQUE_STATUS_BADGES — both live in payments.js. A page that drew
  // its own badges would be a second place for the three states to drift.
  const key = /client\/js\/pages\/payments\.js\?v=(\d+)/.exec(PAGE);
  assert.ok(key, 'the page does not load payments.js');
  const invoice = /client\/js\/pages\/payments\.js\?v=(\d+)/.exec(rd('invoice.html'));
  assert.equal(key[1], invoice[1],
    'payments.js is loaded at a different version here than on invoice.html');
  assert.match(PAGE, /client\/js\/pages\/cheque-calendar\.js\?v=\d+/);
  assert.match(JS, /setChequeStatus\(/);
  assert.match(JS, /chequeStatusBadge\(|chequeStatusLabel\(/);
});

test('CCP3 every page with the sidebar offers Cheque Calendar exactly once', () => {
  ['.', 'server/public'].forEach((dir) => {
    const pages = sidebarPages(dir);
    assert.ok(pages.length > 30, dir + ' has only ' + pages.length + ' sidebar pages');
    pages.forEach((f) => {
      const hits = (rd(dir, f).match(/href="cheque-calendar\.html"/g) || []).length;
      assert.equal(hits, 1, dir + '/' + f + ' offers the Cheque Calendar ' + hits + ' times');
    });
  });
});

test('CCP4 the page is in the permission registry, in both copies of it', () => {
  // A page missing here is not gated in the browser at all: access.js
  // leaves a page that maps to no module alone, by design.
  [['shared', MODULES], ['server/shared', MODULES_SERVER]].forEach(([where, src]) => {
    const reports = /\{\s*key:\s*'reports',[\s\S]*?\},\n/.exec(src);
    assert.ok(reports, where + ': the reports module could not be found');
    assert.match(reports[0], /'cheque-calendar\.html'/,
      where + ': cheque-calendar.html is not listed under the reports module');
  });
  assert.equal(MODULES, MODULES_SERVER, 'the two copies of access-modules.js disagree');
});

test('CCP5 the registry cache key was bumped on every page that loads it', () => {
  // An asset is cached by its ?v= and nothing else. Adding a page to the
  // registry without bumping the key leaves every browser on the old copy,
  // where the new page belongs to no module.
  const keys = new Set();
  ['.', 'server/public'].forEach((dir) => {
    fs.readdirSync(path.join(ROOT, dir))
      .filter(f => f.endsWith('.html'))
      .forEach((f) => {
        const m = /shared\/access-modules\.js\?v=(\d+)/.exec(rd(dir, f));
        if (m) keys.add(m[1]);
      });
  });
  assert.equal(keys.size, 1, 'pages load access-modules.js at different versions: ' + [...keys]);
  assert.ok(Number([...keys][0]) >= 4, 'the access-modules cache key was not bumped');
});

test('CCP6 cheques are placed on cheque_date, never on the day they changed hands', () => {
  // A cheque handed over on 1 March and dated 20 May is money on 20 May.
  // Both the range filter and the grid have to agree on that.
  assert.match(REPORTS, /rangeClause\(params, from, to, 'pm\.cheque_date'\)/);
  assert.match(REPORTS, /pm\.cheque_date IS NOT NULL/);
  assert.match(JS, /ccDayOf\(r\.cheque_date\)/);
  assert.ok(!/byDay[\s\S]{0,80}payment_date/.test(JS),
    'the grid groups by payment_date somewhere');
});

test('CCP7 a failed read is shown as a failure, not as an empty month', () => {
  assert.match(JS, /ccLoadFailed\s*=\s*true/);
  assert.match(JS, /if \(ccLoadFailed\)/);
  // And the totals must not be drawn from a month that did not load.
  const totals = /function renderChequeTotals\(\)[\s\S]*?\n}/.exec(JS);
  assert.ok(totals, 'renderChequeTotals not found');
  assert.match(totals[0], /ccLoadFailed/, 'the totals are drawn without checking the read');
});

test('CCP8 Clear and Bounce follow the server rules: admin only, bounced is terminal', () => {
  const list = /function renderChequeList\(\)[\s\S]*?\n}\n/.exec(JS);
  assert.ok(list, 'renderChequeList not found');
  assert.match(list[0], /isAdminUser\(\)/, 'the buttons are offered without an Admin check');
  assert.match(list[0], /status === 'bounced'/, 'a bounced cheque is still offered a move');
  // setChequeStatus RETURNS a refusal. A bare try/catch would report every
  // refused move as a success.
  const mark = /async function ccMark\([\s\S]*?\n}\n/.exec(JS);
  assert.ok(mark, 'ccMark not found');
  assert.match(mark[0], /!res\.ok|!res \|\| !res\.ok/, 'ccMark does not check the result');
  assert.ok(!/try\s*\{[\s\S]*setChequeStatus/.test(mark[0]),
    'ccMark wraps setChequeStatus in a try/catch, which it does not throw from');
});

test('CCP9 the page never shows a full account number', () => {
  // Payment history names the account, it does not print the number.
  assert.ok(!/account_number/.test(JS), 'the calendar reads account_number');
  assert.ok(!/account_number/.test(REPORTS.slice(REPORTS.indexOf("router.get('/cheques'"))),
    'the cheques endpoint selects account_number');
  assert.match(JS, /bank_nickname/);
});

test('CCP10 the calendar CSS is themed by variable, so dark mode needs no second copy', () => {
  const style = /<style>[\s\S]*?<\/style>/.exec(PAGE);
  assert.ok(style, 'the page has no style block');
  const colours = style[0].match(/(?:background|color|border-left-color|border)\s*:\s*([^;]+);/g) || [];
  colours.forEach((decl) => {
    if (/var\(--|transparent|none|inherit|rgba?\(|\b\d+px\b/.test(decl)) return;
    assert.fail('a hard-coded colour in the calendar CSS: ' + decl.trim());
  });
  assert.ok(!/@media \(prefers-color-scheme/.test(style[0]),
    'the calendar carries its own theme block instead of using the variables');
});
