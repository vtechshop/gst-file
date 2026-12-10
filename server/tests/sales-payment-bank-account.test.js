// The sales side names the account money arrived in.
//
// WHY THIS FILE EXISTS. Cheque tracking made a bank account mandatory for
// bank_transfer and cheque, server-side, for EVERY document type. The
// picker was added to the purchase screens and not to the sales ones, and
// both sales screens went on offering both methods while sending no
// account. The server refused them, so:
//
//   * Invoice Entry saved the invoice and reported "the payment could not
//     be recorded" in a toast — the invoice showed UNPAID against a
//     customer who had paid.
//   * Invoice List's modal simply would not record the payment.
//
// Nothing was corrupted, but money received went unrecorded. These tests
// hold the two halves of the fix: the fields exist, and they are SENT.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

const INV_HTML = rd('invoice.html');
const INV_JS = rd('client', 'js', 'pages', 'invoice-entry.js');
const LIST_HTML = rd('invoice-list.html');
const LIST_JS = rd('client', 'js', 'pages', 'invoice-list.js');
const PAYJS = rd('client', 'js', 'pages', 'payments.js');
const ROUTER = rd('server', 'src', 'routes', 'payments.js');

// The rule being satisfied, read from the server so this file cannot drift
// from it: these are the methods that must carry an account.
test('SPB1 the server still requires an account for exactly these methods', () => {
  assert.match(ROUTER, /BANK_ACCOUNT_REQUIRED = new Set\(\['bank_transfer', 'cheque'\]\)/);
  assert.match(ROUTER, /BANK_ACCOUNT_FORBIDDEN = new Set\(\['cash'\]\)/);
});

// ── Invoice Entry ─────────────────────────────────────────────────────

test('SPB2 invoice entry offers the account and the cheque pair', () => {
  assert.match(INV_HTML, /id="invPaymentBank"/);
  assert.match(INV_HTML, /id="invChequeNumber"/);
  assert.match(INV_HTML, /id="invChequeDate"/);
  assert.match(INV_HTML, /onchange="onInvPaymentModeChange\(\)"/);
  // Every method the server accepts is still offered: the fix must not
  // quietly narrow what a payment can be. Read from the select itself, not
  // from a fixed-size window after its id.
  const sel = /<select id="invPaymentMode"[\s\S]*?<\/select>/.exec(INV_HTML);
  assert.ok(sel, 'the mode select exists');
  ['cash', 'upi', 'bank_transfer', 'cheque', 'card', 'other']
    .forEach(m => assert.match(sel[0], new RegExp('value="' + m + '"'), m + ' is still offered'));
});

test('SPB3 invoice entry SENDS them — the half that was actually missing', () => {
  const call = /const payResult = await recordPayment\([\s\S]*?\);/.exec(INV_JS);
  assert.ok(call, 'the call exists');
  assert.match(call[0], /bankAccountId/);
  assert.match(call[0], /chequeNumber/);
  assert.match(call[0], /chequeDate/);
  // Cash must send none, or the server refuses it the other way. The
  // account now follows the METHOD alone: it used to be skipped for a
  // full payment too, which is why a full payment could not name one.
  assert.match(INV_JS, /const bankAccountId = method === 'cash'\s*\n?\s*\? null/);
  assert.match(INV_JS, /const chequeNumber = method === 'cheque' \? getInvText\('invChequeNumber'\) : null/);
});

test('SPB4 the save is refused BEFORE the invoice is written', () => {
  // Reporting a lost receipt after the fact is what made this bad: the
  // invoice existed, said UNPAID, and the payment was gone.
  assert.match(INV_JS, /function invPaymentFieldError\(\)/);
  const save = INV_JS.indexOf('async function saveInvoice()');
  const check = INV_JS.indexOf('const payFieldError = invPaymentFieldError();', save);
  const write = INV_JS.indexOf('recordPayment(', save);
  assert.ok(check !== -1, 'the save calls it');
  assert.ok(check < write, 'and does so before anything is recorded');
  const fn = /function invPaymentFieldError\(\)[\s\S]*?\n}/.exec(INV_JS)[0];
  assert.match(fn, /bank account the cheque is being deposited into/);
  assert.match(fn, /bank account the money was received in/);
  assert.match(fn, /Enter the cheque number/);
  // Applies whenever a payment is actually being recorded — in full or in
  // part. Only an unpaid invoice has nothing to check.
  assert.match(fn, /if \(status !== 'partial' && status !== 'paid'\) return ''/);
});

test('SPB5 cash names no account, and the fields follow the method', () => {
  const fn = /function onInvPaymentModeChange\(\)[\s\S]*?\n}/.exec(INV_JS)[0];
  assert.match(fn, /bank\.disabled = !blockOn \|\| method === 'cash'/);
  assert.match(fn, /if \(method === 'cash'\) bank\.value = ''/);
  assert.match(fn, /el\.disabled = !blockOn \|\| !isCheque/);
  // The collapsed block wins: nothing here may re-enable a field the
  // payment-status toggle has switched off.
  assert.match(fn, /const blockOn = !mode\.disabled/);
});

// ── Invoice List's payment modal ──────────────────────────────────────

test('SPB6 the payment modal offers and sends them too', () => {
  assert.match(LIST_HTML, /id="mpBank"/);
  assert.match(LIST_HTML, /id="mpChequeNumber"/);
  assert.match(LIST_HTML, /id="mpChequeDate"/);
  assert.match(LIST_HTML, /onchange="onMpMethodChange\(\)"/);
  const call = /const result = await recordPayment\([\s\S]*?\);/.exec(LIST_JS);
  assert.ok(call, 'the call exists');
  assert.match(call[0], /bankAccountId/);
  assert.match(call[0], /chequeNumber/);
  assert.match(call[0], /chequeDate/);
});

test('SPB7 the modal refuses locally, and the refusal is actually shown', () => {
  // setPaymentModalError() renders NOTHING when handed a null error, so a
  // guard that passed null would have been a guard that silently passed.
  assert.match(LIST_JS, /const localError = \(message\) => \(\{ message, status: 400/);
  assert.match(LIST_JS, /setPaymentModalError\(localError\(/);
  assert.strictEqual(/setPaymentModalError\(null,/.test(LIST_JS), false,
    'no guard reports through a null error');
  assert.match(LIST_JS, /A cheque needs both its number and its date/);
});

test('SPB8 the modal reloads accounts each time it opens', () => {
  // An account added from the quick-add on another screen, or by someone
  // else, must be selectable without a page reload.
  const open = /async function openMarkPaymentModal\([\s\S]*?\n}/.exec(LIST_JS)[0];
  assert.match(open, /await loadMpBankAccounts\(\)/);
  assert.match(open, /onMpMethodChange\(\)/);
  assert.match(open, /setInvListValue\('mpChequeNumber', ''\)/, 'and clears the last cheque');
});

// ── the shared quick-add ──────────────────────────────────────────────

test('SPB9 one quick-add serves every screen, and stores no credential', () => {
  assert.match(PAYJS, /function openBankQuickAdd\(onSaved\)/);
  assert.match(PAYJS, /function fillBankAccountSelect\(/);
  // Markup is built here, so a screen gets the whole thing by calling it
  // rather than by copying HTML into its page.
  assert.match(PAYJS, /function _buildBankQuickAddModal\(\)/);
  assert.match(PAYJS, /document\.body\.appendChild\(wrap\)/);
  // The standing rule, on the newest place an account can be typed in.
  const code = PAYJS.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  assert.strictEqual(/\b(password|passwd|pin|otp|cvv|mpin|upi_pin)\b/i.test(code), false,
    'no credential field anywhere in the shared payment library');
});

test('SPB10 the quick-add is offered only to someone whose Save can succeed', () => {
  // Creating an account is adminOnly on the server; an employee with
  // Payments is granted the read and nothing else.
  assert.match(PAYJS, /const isAdmin = typeof isAdminUser === 'function' \? isAdminUser\(\) : true/);
  assert.match(PAYJS, /if \(!isAdmin\) \{[\s\S]{0,160}Only an account owner can add or edit bank accounts/);
  [['invoice.html', INV_HTML, 'invManageBankLink'], ['invoice-list.html', LIST_HTML, 'mpManageBankLink']]
    .forEach(([name, html, id]) => {
      assert.match(html, new RegExp('id="' + id + '"'), name + ' has the link');
      assert.match(html, new RegExp('class="[^"]*\\bd-none\\b[^"]*"[^>]*id="' + id + '"'),
        name + ' starts it hidden');
    });
  // The toggle itself lives in payments.js — one check, called by name from
  // each screen. It used to be these four lines copied per page, which is a
  // permission check that gets missed on the page added next.
  assert.match(PAYJS, /function initManageBankLink\(linkId\)/);
  assert.match(PAYJS, /link\.classList\.toggle\('d-none', !isAdmin\)/);
  assert.match(INV_JS, /initManageBankLink\('invManageBankLink'\)/);
  assert.match(LIST_JS, /initManageBankLink\('mpManageBankLink'\)/);
  [['invoice-entry', INV_JS], ['invoice-list', LIST_JS]].forEach(([name, js]) => {
    assert.strictEqual(/link\.classList\.toggle\('d-none', !isAdmin\)/.test(js), false,
      name + ' must not keep its own copy of the admin check');
  });
});

test('SPB11 a new account fills only an empty picker', () => {
  [['invoice-entry', INV_JS], ['invoice-list', LIST_JS]].forEach(([name, js]) => {
    assert.match(js, /if \(added && bank && !bank\.value && !bank\.disabled\) bank\.value = added\.id/,
      name + ' never repoints a choice already made');
  });
});

test('SPB12 the mirrors cannot disagree with the pages', () => {
  assert.strictEqual(rd('server', 'public', 'invoice.html'), INV_HTML);
  assert.strictEqual(rd('server', 'public', 'invoice-list.html'), LIST_HTML);
  assert.strictEqual(rd('server', 'public', 'client', 'js', 'pages', 'invoice-entry.js'), INV_JS);
  assert.strictEqual(rd('server', 'public', 'client', 'js', 'pages', 'invoice-list.js'), LIST_JS);
  assert.strictEqual(rd('server', 'public', 'client', 'js', 'pages', 'payments.js'), PAYJS);
});

// ══════════════════════════════════════════════════════════════════════
//  The customer's cheque AFTER it is recorded
// ══════════════════════════════════════════════════════════════════════
//
// Recording a cheque was only half of it. The sales list could take one —
// account, number and date — and then said nothing more about it: no
// status, no way to clear or bounce it, and, worst of the three, it summed
// every payment row into "Received So Far" regardless of status.
//
// That last one was a real contradiction on one screen. A customer's
// ₹50,000 cheque dated next month made the dialog read "Received ₹50,000 ·
// Outstanding ₹0" while the invoice's own badge beside it read PARTIAL,
// because the server excludes uncleared cheques from amount_paid. A
// bounced cheque counted as money too.
//
// The purchase list already did all three correctly. These hold the sales
// list to the same rule, which is the SERVER's rule, so the two cannot
// disagree about what has been received.

test('SPB13 Received So Far counts cleared money only, as the server does', () => {
  const fn = /async function refreshPaymentModal\(\)[\s\S]*?\n}/.exec(LIST_JS);
  assert.ok(fn, 'refreshPaymentModal not found');
  assert.match(fn[0], /history\.filter\(paymentCountsAsPaid\)/,
    'the received total must exclude a cheque that has not cleared');
  // The naive sum is what was wrong; it must be gone, not merely shadowed.
  assert.strictEqual(
    /const receivedSoFar = round2\(history\.reduce\(/.test(LIST_JS), false,
    'summing every payment row is the bug this replaced');
  // paymentCountsAsPaid is the one definition, shared with the server's
  // COUNTS_AS_PAID. A local re-implementation would be a second answer.
  assert.match(PAYJS, /function paymentCountsAsPaid\(p\)/);
  assert.ok(!/method !== 'cheque' \|\| chequeStatusKey/.test(LIST_JS),
    'the sales list must not re-implement the rule');
});

test('SPB14 a cheque not yet cleared is shown on its own line, in neither total', () => {
  // Not in Received (it is not money) and not in Outstanding (the customer
  // has handed it over), so it gets a line of its own.
  assert.match(LIST_HTML, /id="mpPendingWrap"/);
  assert.match(LIST_HTML, /id="mpPendingCheques"/);
  // Either attribute order; what matters is that it starts hidden, so a
  // page whose script fails shows the two figures it always showed.
  assert.ok(/id="mpPendingWrap"[^>]*class="[^"]*\bd-none\b/.test(LIST_HTML)
         || /class="[^"]*\bd-none\b[^"]*"[^>]*id="mpPendingWrap"/.test(LIST_HTML),
    'the pending row must start hidden');
  const fn = /async function refreshPaymentModal\(\)[\s\S]*?\n}/.exec(LIST_JS)[0];
  assert.match(fn, /chequeStatusKey\(p\.cheque_status\) === 'pending'/,
    'the pending figure counts pending cheques');
  assert.match(fn, /pendWrap\.classList\.toggle\('d-none', !\(pendingCheques > 0\)\)/,
    'the row stays hidden when nothing is pending, so an ordinary invoice is unchanged');
  // Outstanding is still measured against cleared money, or the two new
  // figures would double-count.
  assert.match(fn, /rec\.total_amount \|\| 0\) - receivedSoFar/);
});

test('SPB15 a cheque row names its number, date, account and status', () => {
  const row = /function renderMpHistoryRow\([\s\S]*?\n}/.exec(LIST_JS);
  assert.ok(row, 'renderMpHistoryRow not found');
  assert.match(row[0], /Cheque no\. ' \+ escBinHtml\(p\.cheque_number\)/);
  assert.match(row[0], /dated ' \+ formatDate\(p\.cheque_date\)/);
  assert.match(row[0], /bankAccountLabel\(mpBankAccountById\(p\.bank_account_id\)\)/);
  assert.match(row[0], /chequeStatusBadge\(status\)/);
  assert.match(row[0], /chequeStatusLabel\(status\)/);
  // Free text through the escaper, every time: a cheque number and a note
  // are both typed by hand.
  assert.ok(!/\$\{p\.cheque_number\}|\$\{p\.note\}|\$\{p\.reference_number\}/.test(row[0]),
    'no raw interpolation of anything the user typed');
});

test('SPB16 Cleared and Bounced follow the server transitions, and are Admin only', () => {
  const row = /function renderMpHistoryRow\([\s\S]*?\n}/.exec(LIST_JS)[0];
  assert.match(row, /if \(isCheque && mayClear\)/, 'offered only on a cheque, only to an owner');
  assert.match(row, /if \(status === 'pending'\) \{[\s\S]{0,260}cleared/,
    'only a pending cheque may be cleared');
  assert.match(row, /if \(status === 'pending' \|\| status === 'cleared'\)/,
    'a bounced cheque is terminal and offered nothing');
  const refresh = /async function refreshPaymentModal\(\)[\s\S]*?\n}/.exec(LIST_JS)[0];
  assert.match(refresh, /const mayClear = typeof isAdminUser === 'function' \? isAdminUser\(\) : true/);

  const mark = /async function markInvoiceChequeStatus\([\s\S]*?\n}/.exec(LIST_JS);
  assert.ok(mark, 'markInvoiceChequeStatus not found');
  // setChequeStatus RETURNS a refusal; a bare await would call every
  // refused move a success.
  assert.match(mark[0], /if \(!result\.ok\)/, 'the result is checked');
  assert.ok(!/try\s*\{/.test(mark[0]), 'it does not throw, so there is nothing to catch');
  // A bounce takes money back off the invoice: confirmed, not a mis-click.
  assert.match(mark[0], /if \(status === 'bounced'\)[\s\S]{0,220}showConfirm/);
  // And the list behind the dialog is reloaded, or the badge would still
  // show the old status.
  assert.match(mark[0], /await loadInvoiceList\(user\.id\)/);
  assert.match(mark[0], /await refreshPaymentModal\(\)/);
  // The type comes from the invoice being worked on - b2b and b2c are
  // different tables and a hardcoded one would update the wrong ledger.
  assert.match(mark[0], /setChequeStatus\(target\.type, target\.id, paymentId, status\)/);
});

test('SPB17 the sales list and the purchase list apply one rule, not two', () => {
  const PURCH_JS = rd('client', 'js', 'pages', 'purchase-list.js');
  for (const [name, src] of [['sales', LIST_JS], ['purchase', PURCH_JS]]) {
    assert.match(src, /filter\(paymentCountsAsPaid\)/, name + ' must count cleared money only');
    assert.match(src, /chequeStatusKey\(p\.cheque_status\) === 'pending'/,
      name + ' must show what is pending');
    assert.match(src, /setChequeStatus\(/, name + ' must be able to move a cheque');
  }
  // Both get the badge from the shared library rather than naming colours.
  assert.ok(!/badge-orange|badge-green|badge-red/.test(
    /function renderMpHistoryRow\([\s\S]*?\n}/.exec(LIST_JS)[0]),
    'the sales row must not hardcode a status colour');
});

test('SPB18 the cache key moved, root and mirror', () => {
  for (const [where, html] of [['invoice-list.html', LIST_HTML],
    ['the mirror', rd('server', 'public', 'invoice-list.html')]]) {
    assert.ok(html.includes('client/js/pages/invoice-list.js?v=37'),
      where + ' must serve invoice-list.js at v=37');
  }
  assert.strictEqual(LIST_JS, rd('server', 'public', 'client', 'js', 'pages', 'invoice-list.js'),
    'the mirrored script must be byte identical');
});

// ══════════════════════════════════════════════════════════════════════
//  "Paid in Full" is a method too
// ══════════════════════════════════════════════════════════════════════
//
// Invoice Entry asked HOW an invoice was paid only when the status was
// Partially Paid. "Paid in Full" — the default, and the commonest case —
// hardcoded cash:
//
//   const method = payStatus === 'paid' ? 'cash' : (...)
//
// So a customer who settled the whole invoice by cheque or bank transfer
// was filed as having paid cash, the account was never recorded, and the
// cheque never entered the register at all. Nothing warned anybody,
// because nothing was refused: cash is a valid payment.
//
// Worse, the fields were collapsed on load. initInvoiceEntry never called
// onInvPaymentStatusChange, so the page opened reading "Paid in Full"
// with Payment Mode, Received In and the cheque pair collapsed and
// disabled, and the only way to reach them was to switch the status to
// something else and back.

test('SPB19 the payment fields open on load, matching the status the page opens on', () => {
  // The select defaults to Paid in Full in the markup, so whatever that
  // status implies must be applied before the user touches anything.
  assert.match(INV_HTML, /<option value="paid" selected>/);
  const init = /async function initInvoiceEntry\(\)[\s\S]*?\n}/.exec(INV_JS);
  assert.ok(init, 'initInvoiceEntry not found');
  assert.match(init[0], /onInvPaymentStatusChange\(\);/,
    'the status handler must run on load, or the fields stay collapsed under the default status');
  // Accounts are loaded first, or the picker opens empty.
  assert.ok(init[0].indexOf('loadInvBankAccounts') < init[0].indexOf('onInvPaymentStatusChange'),
    'bank accounts must be loaded before the picker is shown');
});

test('SPB20 a full payment is asked how it was paid, a part payment is also asked how much', () => {
  const fn = /function onInvPaymentStatusChange\(\)[\s\S]*?\n}/.exec(INV_JS);
  assert.ok(fn, 'onInvPaymentStatusChange not found');
  assert.match(fn[0], /const showDetail = status === 'partial' \|\| status === 'paid'/,
    'the method, account and cheque fields belong to both');
  assert.match(fn[0], /const showAmount = status === 'partial'/,
    '"Paid in Full" already says the amount; a second field would be a second source of truth');
  assert.match(fn[0], /invPaymentDetailGroup'\)\?\.classList\.toggle\('collapsed', !showDetail\)/);
  assert.match(fn[0], /invPaymentAmountGroup'\)\?\.classList\.toggle\('collapsed', !showAmount\)/);
  // The old single flag must be gone, not merely shadowed.
  assert.strictEqual(/const show = status === 'partial';/.test(INV_JS), false,
    'the one-flag version is the bug this replaced');
});

test('SPB21 the recorded method is the one chosen, never hardcoded', () => {
  assert.strictEqual(/payStatus === 'paid' \? 'cash'/.test(INV_JS), false,
    '"Paid in Full" must not be filed as cash whatever the customer actually did');
  const save = /if \(wasNewInvoice && !isTypeChange\) \{[\s\S]*?\n  \}/.exec(INV_JS);
  assert.ok(save, 'the initial-payment block not found');
  assert.match(save[0], /const method = document\.getElementById\('invPaymentMode'\)\?\.value \|\| 'cash'/);
  // The account follows the method alone now, not the status.
  assert.match(save[0], /const bankAccountId = method === 'cash'\s*\n?\s*\? null :/);
  assert.strictEqual(/method === 'cash' \|\| payStatus === 'paid'/.test(INV_JS), false,
    'a full payment by transfer or cheque must still carry its account');
  // And the cheque pair is sent for a cheque, whatever the status.
  assert.match(save[0], /const chequeNumber = method === 'cheque' \? getInvText\('invChequeNumber'\) : null/);
  assert.match(save[0], /const chequeDate = method === 'cheque' \? getInvText\('invChequeDate'\) : null/);
});

test('SPB22 a full payment is validated before the invoice is written', () => {
  const fn = /function invPaymentFieldError\(\)[\s\S]*?\n}/.exec(INV_JS);
  assert.ok(fn, 'invPaymentFieldError not found');
  assert.match(fn[0], /if \(status !== 'partial' && status !== 'paid'\) return ''/,
    'both statuses are checked, because the server refuses both the same way');
  assert.match(fn[0], /method === 'bank_transfer' \|\| method === 'cheque'/);
  assert.match(fn[0], /Enter the cheque number/);
  assert.match(fn[0], /Give the cheque date/);
  // Still called before the save, so a refusal does not arrive after the
  // invoice already exists.
  assert.match(INV_JS, /const payErr = invPaymentFieldError\(\)|invPaymentFieldError\(\)/);
});

test('SPB23 the cache key moved with the script, root and mirror', () => {
  for (const [where, html] of [['invoice.html', INV_HTML],
    ['the mirror', rd('server', 'public', 'invoice.html')]]) {
    assert.ok(html.includes('client/js/pages/invoice-entry.js?v=46'),
      where + ' must serve invoice-entry.js at v=46');
  }
  assert.strictEqual(INV_JS, rd('server', 'public', 'client', 'js', 'pages', 'invoice-entry.js'),
    'the mirrored script must be byte identical');
});
