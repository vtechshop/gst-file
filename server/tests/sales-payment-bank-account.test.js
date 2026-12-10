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
  // Cash must send none, or the server refuses it the other way.
  assert.match(INV_JS, /const bankAccountId = \(method === 'cash' \|\| payStatus === 'paid'\)\s*\n?\s*\? null/);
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
  // Only applies when a partial payment is actually being recorded.
  assert.match(fn, /if \(status !== 'partial'\) return ''/);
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
