// "Your session has expired" — said only when it is true.
//
// THE FAILURE THIS SUITE EXISTS FOR
//
// Saving a Sales Bill (POST /invoices/:type/save-with-items) answered
// "Your session has expired — please sign in again.", cleared the token
// and bounced the user to the login page, losing the bill they had typed
// — for refusals that had nothing to do with the token's age.
//
// classifyApiError() in client/js/api/apiClient.js decided "the session
// is gone" from two signals that carry no such information:
//
//   code === 'forbidden'   'forbidden' is CODE_BY_STATUS[403] in
//                          middleware/errorHandler.js — the DEFAULT code
//                          stamped on any 403 thrown without one. So a
//                          403 that simply forgot to name itself was
//                          reported as an expiry.
//   !code                  any 401/403 whose body was not our JSON: a
//                          proxy's HTML error page, or a rate limiter in
//                          front of the app.
//
// and then handleApiError() ignored the classified message and toasted
// one hardcoded sentence for every teardown, so even the cases it got
// right told the user the wrong cause.
//
// Two places in the codebase had already hit this and worked around it
// instead of fixing it — routes/auth.js:165 invents
// 'invalid_credentials' so a mistyped password is not called an expiry,
// and routes/generic.js:316 returns 409 rather than 403 for the same
// reason. Those workarounds are load-bearing and are pinned here too.
//
// The mirror image was also wrong: 'session_revoked' (a bumped
// session_epoch — password or access changed) and 'account_inactive' (a
// deactivated employee) DO make the token worthless, and neither tore
// the session down, so the user sat on a page holding a dead token.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const rd = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

const CLIENT = rd('client', 'js', 'api', 'apiClient.js');
const MIRROR = rd('server', 'public', 'client', 'js', 'api', 'apiClient.js');
const AUTH_MW = rd('server', 'src', 'middleware', 'auth.js');
const ACCESS_MW = rd('server', 'src', 'middleware', 'access.js');
const ERRORS = rd('server', 'src', 'middleware', 'errorHandler.js');

// apiClient.js is declarations only — no top-level work — so it can be
// evaluated whole and its functions called directly. The browser globals
// it closes over are stubbed; nothing here makes a request.
function sandbox() {
  const log = { toasts: [], redirects: [], cleared: 0, errors: [] };
  const store = { gst_jwt: 'a.token.value' };
  const sb = {
    console: { error: (...a) => log.errors.push(a) },
    JSON, Math, Date, Object, Array, String, Number, Set, Map,
    parseInt, parseFloat, isNaN, Promise, encodeURIComponent, URLSearchParams,
    API_BASE_URL: 'http://test.invalid/api',
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; log.cleared += 1; }
    },
    showToast: (text, type) => log.toasts.push({ text, type }),
    fetch: () => { throw new Error('no test may make a request'); },
    setTimeout: (fn) => { log.redirects.push('scheduled'); return 0; },
    clearTimeout: () => {}
  };
  sb.window = sb;
  sb.globalThis = sb;
  sb.location = { pathname: '/invoice.html', href: '/invoice.html' };
  sb.window.location = sb.location;
  vm.createContext(sb);
  vm.runInContext(CLIENT, sb, { filename: 'apiClient.js' });
  return { sb, log, store };
}

// One failure, classified and reported, with the session flag, the
// sentence the user is shown, and whether the token survived.
function report(error, context) {
  const { sb, log, store } = sandbox();
  const c = sb.handleApiError(error, context || 'Could not save the invoice');
  return {
    session: c.session,
    message: c.message,
    toast: log.toasts.length ? log.toasts[0].text : null,
    tokenKept: store.gst_jwt !== undefined,
    redirected: log.redirects.length > 0
  };
}

// ── The bug, as it was reported ──────────────────────────────────────

test('SX1 a 403 that never named a code is NOT called an expired session', () => {
  // The exact shape the Sales Bill save produced: errorHandler stamps
  // CODE_BY_STATUS[403] on a 403 thrown without a code, and the browser
  // read that default as evidence the token had aged out.
  const r = report({ status: 403, code: 'forbidden',
    message: 'You cannot delete the business profile.' });

  assert.strictEqual(r.session, false,
    'a 403 means authenticated-and-refused, which is not a sign-in problem');
  assert.strictEqual(r.tokenKept, true, 'the token must NOT be cleared');
  assert.strictEqual(r.redirected, false, 'and the user must not be bounced to sign in');
  assert.match(r.toast, /cannot delete the business profile/,
    'the server said what was actually refused; that is what the user must read');
  assert.equal(/session has expired/i.test(r.toast), false,
    'nothing here expired');
});

test('SX2 a permission refusal keeps the user on the page, with their work', () => {
  // An employee without `sales: create` saving a bill. Signing them out
  // of a page they are entitled to use - and losing the bill - is a worse
  // answer than telling them no.
  for (const code of ['permission_denied', 'admin_only']) {
    const r = report({ status: 403, code,
      message: 'You do not have permission to create here.' });
    assert.strictEqual(r.session, false, code + ' must not end the session');
    assert.strictEqual(r.tokenKept, true, code + ' must not clear the token');
    assert.match(r.toast, /permission to create/, code + ' must report what was refused');
  }
});

test('SX3 a password that must be changed does not sign the user out', () => {
  // They need to STAY, on the change-password flow, which is the one
  // thing that temporary password buys.
  const r = report({ status: 403, code: 'password_change_required',
    message: 'Please set a new password before continuing.' });
  assert.strictEqual(r.session, false);
  assert.strictEqual(r.tokenKept, true, 'the token is what gets them to the password form');
  assert.match(r.toast, /set a new password/);
});

test('SX4 a mistyped password on the sign-in form is not an expired session', () => {
  // routes/auth.js:165 invents 'invalid_credentials' precisely so this
  // 401 is not read as a teardown. That workaround must keep working,
  // and must no longer be the only thing standing between a wrong
  // password and a false expiry message.
  const r = report({ status: 401, code: 'invalid_credentials',
    message: 'Invalid email or password.' }, 'Sign-in failed');
  assert.strictEqual(r.session, false);
  assert.strictEqual(r.tokenKept, true);
  assert.match(r.toast, /Invalid email or password/);
  assert.equal(/session has expired/i.test(r.toast), false);
});

// ── The refusals that DO end a session ───────────────────────────────

test('SX5 a genuinely expired token is still torn down, and still says so', () => {
  const r = report({ status: 401, code: 'token_expired',
    message: 'Your session has expired — please sign in again.' });
  assert.strictEqual(r.session, true, 'this one really is an expiry');
  assert.strictEqual(r.tokenKept, false, 'the dead token must be cleared');
  assert.strictEqual(r.redirected, true, 'and the user sent to sign in');
  assert.match(r.toast, /session has expired/);
});

test('SX6 a missing token says "sign in", not "expired"', () => {
  // middleware/auth.js answers auth_required with 'Please sign in to
  // continue.' - the token was never sent, so nothing aged out. The old
  // code tore this down (right) with the expiry sentence (wrong).
  const r = report({ status: 401, code: 'auth_required',
    message: 'Please sign in to continue.' });
  assert.strictEqual(r.session, true, 'no usable token: the session is over');
  assert.strictEqual(r.tokenKept, false);
  assert.match(r.toast, /Please sign in to continue/);
  assert.equal(/expired/i.test(r.toast), false,
    'a token that was never there did not expire');
});

test('SX7 a revoked session is torn down — it never used to be', () => {
  // THE MIRROR-IMAGE BUG. middleware/access.js bumps session_epoch on a
  // password reset or an access change and refuses every older token.
  // 'session_revoked' was absent from the old list, so the user kept a
  // token the server would refuse for ever and was never sent to sign in.
  const r = report({ status: 401, code: 'session_revoked',
    message: 'Your session has ended because the account password or access was changed. Please sign in again.' });
  assert.strictEqual(r.session, true, 'a revoked token is a dead token');
  assert.strictEqual(r.tokenKept, false, 'it must be cleared');
  assert.strictEqual(r.redirected, true);
  assert.match(r.toast, /password or access was changed/,
    'and the real reason shown - not a claim that it expired');
});

test('SX8 a deactivated employee is signed out, with the reason', () => {
  // The other half of the mirror-image bug.
  const r = report({ status: 403, code: 'account_inactive',
    message: 'This employee account has been deactivated. Contact your administrator.' });
  assert.strictEqual(r.session, true, 'a deactivated account cannot use its token');
  assert.strictEqual(r.tokenKept, false);
  assert.match(r.toast, /deactivated/);
  assert.equal(/expired/i.test(r.toast), false);
});

// ── The edges ────────────────────────────────────────────────────────

test('SX9 a bare 401 from something that is not our API still ends the session', () => {
  // A proxy or an HTML error page: apiErrorFrom() leaves code ''. 401 is
  // by definition "this credential was not accepted", so the safe reading
  // is that the token cannot be relied on. A bare 403 is the opposite -
  // authenticated and refused - and must not sign anyone out.
  const bare401 = report({ status: 401, code: '', message: '' });
  assert.strictEqual(bare401.session, true, 'an unexplained 401 is still an auth failure');
  assert.strictEqual(bare401.tokenKept, false);
  assert.match(bare401.toast, /Please sign in/,
    'with a generic sentence, because the server gave us none');

  const bare403 = report({ status: 403, code: '', message: 'Request failed (403)' });
  assert.strictEqual(bare403.session, false,
    'an unexplained 403 is a refusal, not a sign-in problem');
  assert.strictEqual(bare403.tokenKept, true);
});

test('SX10 a dropped connection never signs anyone out', () => {
  // Unchanged, and the most important non-regression here: the token is
  // perfectly good and the user must not lose their work to a flaky
  // network.
  const r = report({ status: 0, code: 'network', networkError: true,
    message: 'Could not reach the server.' });
  assert.strictEqual(r.session, false);
  assert.strictEqual(r.tokenKept, true);
  assert.match(r.toast, /check your connection/);
});

test('SX11 one teardown, however many requests fail together', () => {
  // A page loads six tables at once; all six 401 together. Without the
  // guard that is six toasts and six competing redirects.
  const { sb, log, store } = sandbox();
  for (let i = 0; i < 6; i += 1) {
    sb.handleApiError({ status: 401, code: 'token_expired',
      message: 'Your session has expired — please sign in again.' }, 'Could not load');
  }
  assert.strictEqual(log.toasts.length, 1, 'exactly one toast');
  assert.strictEqual(log.redirects.length, 1, 'exactly one redirect');
  assert.strictEqual(store.gst_jwt, undefined, 'and the token is gone');
});

test('SX12 every failure is still logged with its status and code', () => {
  // The console line is the only thing anyone debugging a report like
  // this has to go on, so it must name both.
  const { sb, log } = sandbox();
  sb.handleApiError({ status: 403, code: 'permission_denied', message: 'No.' },
    'Could not save the invoice');
  assert.strictEqual(log.errors.length, 1);
  const line = log.errors[0];
  assert.ok(line.includes(403), 'the status must be logged');
  assert.ok(line.includes('permission_denied'), 'and the code');
});

// ── The contract between the two halves ──────────────────────────────

test('SX13 every session-ending code the server sends is handled, and no other', () => {
  // The browser's list and the server's vocabulary have to agree. A code
  // the server starts sending that this list has never heard of would be
  // reported as an ordinary refusal and leave a dead token in place.
  const listed = CLIENT.match(/const SESSION_IS_DEAD = new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(listed, 'the decision must be an explicit, readable list');
  const codes = listed[1].match(/'([a-z_]+)'/g).map(s => s.replace(/'/g, ''));
  assert.deepStrictEqual(codes.slice().sort(),
    ['account_inactive', 'auth_required', 'session_revoked', 'token_expired'],
    'exactly the four refusals that make a token worthless');

  // Each one is really emitted by the server, so none of the four is dead
  // code guarding a case that cannot happen.
  const server = AUTH_MW + ACCESS_MW;
  for (const code of codes) {
    assert.ok(server.includes("'" + code + "'"),
      'the server must actually send ' + code);
  }
});

test('SX14 the status-derived default code is never read as a lost session', () => {
  // This is the root cause, pinned. 'forbidden' is a DEFAULT, not a
  // statement about the token, and must never again appear in the
  // session list.
  assert.match(ERRORS, /403: 'forbidden'/,
    'errorHandler still stamps this default on an uncoded 403');
  const listed = CLIENT.match(/const SESSION_IS_DEAD = new Set\(\[([\s\S]*?)\]\)/)[1];
  assert.equal(/forbidden/.test(listed), false,
    "'forbidden' is errorHandler's default for a 403 and proves nothing about the session");
  // And the old shortcut must not come back in any form.
  assert.equal(/session:\s*(true|status === 403)/.test(CLIENT), false,
    'the session flag must be decided from the code list, never from the status alone');
});

test('SX15 the teardown toast is the classified message, not a hardcoded one', () => {
  // The hardcoded sentence is what made every teardown claim an expiry.
  // From the session branch to the END of it, not to the first `return c;`
  // - that one is the de-duplication guard and sits above the toast.
  const teardown = CLIENT.slice(CLIENT.indexOf('if (c.session)'));
  const block = teardown.slice(0, teardown.indexOf('\n  }'));
  assert.match(block, /showToast\(c\.message/,
    'the toast must say what actually happened');
  assert.equal(/showToast\('Your session has expired/.test(block), false,
    'and must not hardcode an expiry for every case');
  // The teardown itself is unchanged - this fix is about the diagnosis,
  // not about weakening the response to a genuinely dead session.
  assert.match(block, /clearToken\(\)/, 'a dead token is still cleared');
  assert.match(block, /index\.html/, 'and the user still returns to sign in');
});

test('SX16 the workarounds that exist because of this bug still hold', () => {
  // Both are load-bearing today and would become quiet traps if removed
  // without reading this suite.
  assert.match(rd('server', 'src', 'routes', 'auth.js'), /'invalid_credentials'/,
    'a wrong password must keep its own code');
  assert.match(rd('server', 'src', 'routes', 'generic.js'), /409 and not 403/,
    'the generic delete guard must keep its explanation');
});

test('SX17 nothing in the fix weakens the server or widens a session', () => {
  // The whole change is in how a refusal is REPORTED. The server's own
  // rules are untouched, and no lifetime was extended.
  assert.match(AUTH_MW, /jwt\.verify\(token, process\.env\.JWT_SECRET\)/,
    'the token is still verified against the secret');
  assert.match(AUTH_MW, /TokenExpiredError/, 'expiry is still the server\'s call');
  assert.match(ACCESS_MW, /req\.tokenEpoch !== row\.session_epoch/,
    'epoch revocation is still enforced');
  // Judged on the CODE, with comments stripped: this file names
  // JWT_EXPIRES_IN when it explains whose decision expiry is, and
  // explaining the rule is not implementing it.
  const code = CLIENT
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
  assert.equal(/JWT_EXPIRES_IN/.test(code), false,
    'the browser has no opinion about how long a token lives');
  // No client-side expiry guessing: the server decides, always.
  assert.equal(/atob\(|jwt_decode|JSON\.parse\(atob/.test(code), false,
    'the browser must never decode the token to judge it itself');
});

test('SX18 the mirror is byte-identical and the cache key moved', () => {
  // server/public is what Hostinger serves. apiClient.js is loaded by
  // every page including the login page, so a stale copy here is a stale
  // copy everywhere.
  assert.strictEqual(MIRROR, CLIENT,
    'server/public/client/js/api/apiClient.js must match the root file');

  const pages = fs.readdirSync(ROOT).filter(f => f.endsWith('.html'));
  let seen = 0;
  let key = null;
  for (const page of pages) {
    const m = rd(page).match(/apiClient\.js\?v=(\d+)/);
    if (!m) continue;
    seen += 1;
    const v = Number(m[1]);
    assert.ok(v >= 31, page + ' must serve apiClient.js at v=31 or later, not v=' + v);
    if (key === null) key = v;
    assert.strictEqual(v, key,
      page + ' serves apiClient.js at v=' + v + ' while another page serves v=' + key);
    assert.ok(rd('server', 'public', page).includes('apiClient.js?v=' + v),
      'server/public/' + page + ' must serve the same key');
  }
  assert.ok(seen > 20, 'apiClient.js is loaded by every page; found only ' + seen);
});
