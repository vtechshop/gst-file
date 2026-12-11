// POST /api/invoice-read (then /api/invoice-scan) answered 403 to every employee.
//
// The cause was not an authorization rule that decided wrongly — it was a
// rule that had nothing to decide with. Every /api request goes through
// enforceModuleAccess(), which resolves the path to a module via
// accessModuleForApiPath() in shared/access-modules.js. '/invoice-read'
// and '/bill-read' were not in any module's `api` list, so the lookup
// answered null, and null is deliberately refused as Admin-only (see the
// comment above enforceModuleAccess: "an endpoint no module claims is
// treated as ADMIN-ONLY, not as open"). That default is right — it fails
// visibly rather than handing out access nobody granted — so the fix is
// the missing registry entry, not a weaker gate.
//
// What these tests pin down:
//   • the two prefixes resolve, and resolve to the module whose page owns
//     the scanner (invoice.html → invoices, purchases.html → purchases);
//   • resolving them did not widen anything: an employee still needs the
//     module's own create permission, and one module's grant does not
//     reach the other's scanner;
//   • no OTHER mounted /api router is missing from the registry, which is
//     what stops this exact bug coming back with the next router;
//   • the refusal, when it is correct, arrives as the JSON envelope the
//     browser can read — not a bare status.
//
// No database and no network: the pool is required by middleware/access.js
// at load, so DATABASE_URL is forced below to a dead DSN. `pg` does not
// connect until a query, and nothing here queries.
process.env.DATABASE_URL =
  'postgresql://invoice_scan_403_test:unused@127.0.0.1:1/unused_never_connected';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const express = require('express');

const ROOT = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const {
  ACCESS_MODULES, ACCESS_GRANTABLE, accessModuleForApiPath, accessActionForMethod
} = require('../../shared/access-modules');
const { enforceModuleAccess } = require('../src/middleware/access');
const { errorHandler } = require('../src/middleware/errorHandler');

const APP_JS = fs.readFileSync(path.join(__dirname, '..', 'src', 'app.js'), 'utf8');

// Permission maps, as routes/employees.js stores them.
const grant = (module, ...actions) => ({ [module]: actions });
const EVERY_MODULE = ACCESS_GRANTABLE.reduce((a, m) => {
  a[m.key] = ['view', 'create', 'edit', 'delete'];
  return a;
}, {});

// Runs the real middleware and reports what it decided, with no server.
function decide(method, baseUrl, subPath, identity) {
  const req = { method, baseUrl, path: subPath, body: {}, ...identity };
  let outcome;
  enforceModuleAccess(req, {}, (err) => {
    outcome = err
      ? { allowed: false, status: err.status, code: err.code, message: err.message }
      : { allowed: true };
  });
  assert.ok(outcome, 'enforceModuleAccess must always call next()');
  return outcome;
}

const admin = { isAdmin: true, permissions: null };
const employee = (permissions) => ({ isAdmin: false, permissions });

// ── The registry entry itself ────────────────────────

test('IS1 both copies of the registry still agree byte-for-byte', () => {
  // Nothing automates the mirror, and the server reads server/shared while
  // the browser is served the same directory at /shared. A fix applied to
  // one copy only would pass every test below and change nothing in
  // production.
  assert.equal(
    read('server/shared/access-modules.js'),
    read('shared/access-modules.js'),
    'shared/access-modules.js and server/shared/access-modules.js must be identical'
  );
});

test('IS2 the two scan prefixes resolve to the module whose page owns them', () => {
  assert.equal(accessModuleForApiPath('/invoice-read'), 'invoices');
  assert.equal(accessModuleForApiPath('/bill-read'), 'purchases');
  // Sub-paths too — the page polls the job it started.
  assert.equal(accessModuleForApiPath('/invoice-read/job/abc123'), 'invoices');
});

test('IS3 the owning module is the one that loads the scanner script', () => {
  // The mapping is only right because of this: invoice.html is gated on
  // `invoices` and is the only page that posts to /api/invoice-read;
  // purchases.html is gated on `purchases` and is the only page that posts
  // to /api/bill-read. If a scanner is ever added to a second page, this
  // test fails and the mapping has to be reconsidered rather than assumed.
  const pageFor = (mod) => ACCESS_MODULES.find(m => m.key === mod).pages;
  const loadsScript = (script) => fs.readdirSync(ROOT)
    .filter(f => f.endsWith('.html'))
    .filter(f => new RegExp('src="client/js/pages/' + script + '\\.js\\?').test(read(f)));

  assert.deepEqual(loadsScript('invoice-scan'), ['invoice.html']);
  assert.ok(pageFor('invoices').includes('invoice.html'));

  assert.deepEqual(loadsScript('purchase-scan'), ['purchases.html']);
  assert.ok(pageFor('purchases').includes('purchases.html'));
});

test('IS4 matching is still on a path boundary, so nothing nearby was widened', () => {
  for (const p of ['/invoice-reader', '/bill-reader', '/invoiceread', '/scan',
                   // Both old '-scan' paths must stay unclaimed: the host's
                   // WAF refused them, which is why the routes moved.
                   '/invoice-scan', '/bill-scan']) {
    assert.equal(accessModuleForApiPath(p), null, p + ' must not resolve');
  }
});

// ── The recurrence guard ─────────────────────────────

test('IS5 every mounted /api router resolves to a module', () => {
  // This is the test that would have caught the bug the day the scanner
  // was added. Two mounts are exempt, each for a stated reason:
  //   /api/auth, /api/verify — PUBLIC_API in app.js; the gate skips them.
  //   /api/documents        — one router for thirteen document types, so
  //                           enforceModuleAccess resolves it from the
  //                           TYPE in its own branch, before this lookup.
  const EXEMPT = new Set(['/api/auth', '/api/verify', '/api/documents']);
  const mounts = [...new Set(
    [...APP_JS.matchAll(/app\.use\('(\/api\/[^']+)'/g)].map(m => m[1])
  )];
  assert.ok(mounts.length >= 20, 'found the mounts: ' + mounts.length);

  const unclaimed = mounts
    .filter(m => !EXEMPT.has(m))
    .filter(m => !accessModuleForApiPath(m.replace(/^\/api/, '')));

  assert.deepEqual(unclaimed, [],
    'these routers are mounted but claimed by no module, so every employee '
    + 'gets 403 admin_only on them — add the prefix to the owning module in '
    + 'shared/access-modules.js (both copies), or add it to EXEMPT here with '
    + 'the reason it is handled elsewhere');
});

// ── The failure, reproduced ──────────────────────────

test('IS6 an unclaimed prefix is still refused as Admin-only — the original failure', () => {
  // The defect reproduced on a path that really is claimed by nobody. This
  // is what POST /api/invoice-read did before the registry entry existed,
  // and it must keep doing it for any path nobody has claimed yet.
  const r = decide('POST', '/api/not-in-the-registry', '/', employee(EVERY_MODULE));
  assert.equal(r.allowed, false);
  assert.equal(r.status, 403);
  assert.equal(r.code, 'admin_only');
  // Even a caller holding every grantable module is refused, which is why
  // the symptom looked like a permissions bug and was not one.
});

test('IS7 an employee who may create an invoice may now start the scan', () => {
  assert.deepEqual(
    decide('POST', '/api/invoice-read', '/', employee(grant('invoices', 'view', 'create'))),
    { allowed: true }
  );
  assert.deepEqual(
    decide('POST', '/api/bill-read', '/', employee(grant('purchases', 'view', 'create'))),
    { allowed: true }
  );
});

test('IS8 and an Admin was never the one affected', () => {
  assert.deepEqual(decide('POST', '/api/invoice-read', '/', admin), { allowed: true });
  assert.deepEqual(decide('POST', '/api/bill-read', '/', admin), { allowed: true });
});

// ── What the fix must NOT have widened ───────────────

test('IS9 view-only is not enough to start a scan', () => {
  const r = decide('POST', '/api/invoice-read', '/', employee(grant('invoices', 'view')));
  assert.equal(r.allowed, false);
  assert.equal(r.status, 403);
  assert.equal(r.code, 'permission_denied');
});

test('IS10 no grant at all is still refused', () => {
  for (const permissions of [{}, null, undefined, grant('dashboard', 'view')]) {
    const r = decide('POST', '/api/invoice-read', '/', employee(permissions));
    assert.equal(r.allowed, false, 'refused for ' + JSON.stringify(permissions));
    assert.equal(r.status, 403);
  }
});

test('IS11 one module\'s grant does not reach the other module\'s scanner', () => {
  // A purchases clerk cannot read customer invoices through the invoice
  // scanner, and vice versa.
  const a = decide('POST', '/api/invoice-read', '/', employee(grant('purchases', 'view', 'create')));
  assert.equal(a.allowed, false);
  assert.equal(a.code, 'permission_denied');

  const b = decide('POST', '/api/bill-read', '/', employee(grant('invoices', 'view', 'create')));
  assert.equal(b.allowed, false);
  assert.equal(b.code, 'permission_denied');
});

test('IS12 polling the job needs view, deleting it needs delete', () => {
  // METHOD_ACTION maps GET to view and DELETE to delete, so the scan
  // inherits the ordinary verb rules rather than a special case.
  assert.equal(accessActionForMethod('GET'), 'view');
  assert.equal(accessActionForMethod('DELETE'), 'delete');

  assert.deepEqual(
    decide('GET', '/api/invoice-read', '/job/abc123', employee(grant('invoices', 'view'))),
    { allowed: true }
  );
  const d = decide('DELETE', '/api/invoice-read', '/job/abc123', employee(grant('invoices', 'view', 'create')));
  assert.equal(d.allowed, false);
  assert.equal(d.code, 'permission_denied');
});

test('IS13 `invoices: create` is not a write grant in disguise', () => {
  // The permission chosen is only defensible because the scanner cannot
  // store anything: it reads a document and returns fields. If it ever
  // acquires the pool, the grant it sits behind has to be reconsidered.
  for (const f of ['src/routes/invoice-scan.js', 'src/routes/bill-scan.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.equal(/require\(['"][^'"]*config\/pool['"]\)/.test(src), false,
      f + ' must not import the pool — see the note in shared/access-modules.js');
  }
});

// ── The refusal on the wire ──────────────────────────

test('IS14 the refusal reaches the browser as readable JSON, over real multipart', async () => {
  // apiErrorFrom() in client/js/api/apiClient.js reads body.error.message
  // and falls back to 'Request failed (<status>)' when there is none, so a
  // 403 with an unparseable body would tell the user nothing. This posts an
  // actual multipart form at an actual listening server and checks what
  // comes back, refused and allowed.
  const app = express();
  app.use('/api', (req, _res, next) => { Object.assign(req, req.app.get('identity')); next(); });
  app.use('/api', enforceModuleAccess);
  app.use('/api/invoice-read', express.Router().post('/', (_req, res) => res.status(202).json({ jobId: 'j1' })));
  app.use(errorHandler);

  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const url = `http://127.0.0.1:${srv.address().port}/api/invoice-read`;
    const postPdf = async () => {
      const form = new FormData();
      form.append('files', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), 'bill.pdf');
      const res = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer t' }, body: form });
      return { status: res.status, ctype: res.headers.get('content-type'), body: await res.json() };
    };

    app.set('identity', employee(grant('invoices', 'view')));
    const refused = await postPdf();
    assert.equal(refused.status, 403);
    assert.match(refused.ctype, /application\/json/);
    assert.equal(refused.body.error.code, 'permission_denied');
    assert.ok(refused.body.error.message.length > 10,
      'the browser must get a sentence, not just a status');

    app.set('identity', employee(grant('invoices', 'view', 'create')));
    const allowed = await postPdf();
    assert.equal(allowed.status, 202);
    assert.equal(allowed.body.jobId, 'j1');
  } finally {
    srv.close();
  }
});

// ── Order of the gate, which the fix relies on ───────

test('IS15 module access is still decided on the real caller, before the owner swap', () => {
  // actAsAccountOwner() replaces req.userId with the account owner's id.
  // enforceModuleAccess must run BEFORE it, or an employee would be judged
  // as the owner and every refusal above would evaporate.
  // The /api chain only — app.js also DEFINES actAsAccountOwner further up,
  // and the definition's position says nothing about the order it runs in.
  const chain = APP_JS.slice(APP_JS.indexOf("app.use('/api', (req, res, next) =>"));
  assert.ok(chain.startsWith("app.use('/api'"), 'found the /api chain in app.js');
  const gate = chain.replace(/\/\/[^\n]*/g, '');
  const enforceAt = gate.indexOf('enforceModuleAccess(req, res');
  const actAt = gate.indexOf('actAsAccountOwner(req, res');
  assert.ok(enforceAt > 0 && actAt > 0, 'both are called in the /api chain');
  assert.ok(enforceAt < actAt,
    'enforceModuleAccess must be called before actAsAccountOwner');
});
