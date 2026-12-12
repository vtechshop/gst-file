// =============================================
// GST Billing Backend
//
// Product Sync (routes/product-sync.js) deserves a callout: every
// account here is a different company, each with its own website and
// product catalog, so that catalog's URL/key live per-company in
// profiles (product_api_url/product_api_key) — never a process-wide
// env var. See that file's header for the full per-tenant proxy shape.
// =============================================

require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const authRoutes = require('./routes/auth');
const employeeRoutes = require('./routes/employees');
const { requireAuth } = require('./middleware/auth');
const { loadAccount, enforceModuleAccess } = require('./middleware/access');

// See the chain below. Keeps the real caller available for authorship while
// every existing ownership clause keeps reading req.userId.
function actAsAccountOwner(req, res, next) {
  req.actorUserId = req.userId;
  if (req.accountOwnerId) req.userId = req.accountOwnerId;
  next();
}
const backupRoutes = require('./routes/backup');
const invoiceRoutes = require('./routes/invoices');
const documentRoutes = require('./routes/documents');
const purchaseRoutes = require('./routes/purchases');
const salesReturnRoutes = require('./routes/sales-returns');
const cdnNoteRoutes = require('./routes/cdn-notes');
const paymentsRoutes = require('./routes/payments');
const uploadRoutes = require('./routes/uploads');
const productSyncRoutes = require('./routes/product-sync');
const billScanRoutes = require('./routes/bill-scan');
const invoiceScanRoutes = require('./routes/invoice-scan');
const gstVerifyRoutes = require('./routes/gst-verify');
const verifyRoutes = require('./routes/verify');
const warrantyRoutes = require('./routes/warranties');
const assetRoutes = require('./routes/assets');
const stockRoutes = require('./routes/stock');
const reportsRoutes = require('./routes/reports');
const purchaseOrderRoutes = require('./routes/purchase-orders');
const purchaseNoteRoutes = require('./routes/purchase-notes');
const { mountGenericRoutes } = require('./routes/generic');
const { errorHandler } = require('./middleware/errorHandler');

const PORT = process.env.PORT || 4000;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN || 'http://localhost:5500')
  .split(',').map(s => s.trim()).filter(Boolean);

const app = express();

// One proxy sits in front of this app in production (Render's load
// balancer, which sets X-Forwarded-For). Without this, Express reports
// every request as coming from the proxy's own address, so the rate
// limiter below keyed EVERY user in the world to a single bucket — one
// busy session could exhaust the 600-request window for everyone, and
// express-rate-limit logged ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on every
// request to say so.
//
// A hop count, not `true`. `true` trusts the whole X-Forwarded-For chain
// including the part the CLIENT can write, which would let anyone spoof
// a fresh address per request and bypass the limiter completely — the
// opposite of the problem being fixed. `1` takes the address Render's
// balancer appended and nothing further left of it.
//
// Locally there is no proxy and no X-Forwarded-For, so req.ip stays the
// real connecting address and nothing changes.
app.set('trust proxy', 1);

// Gzip every response big enough to be worth it. These endpoints return
// plain JSON arrays — highly repetitive keys — which compress by roughly
// 90%, and the report pages fetch a few MB of them. Mounted before the
// routes so it wraps every one of them, and before CORS/helmet only by
// convention: it just wires up res.write/res.end, it never short-circuits.
// Clients that don't send Accept-Encoding still get identical plain JSON,
// so no endpoint, payload shape or status code changes.
app.use(compression());

app.use(helmet());
// Takes the REQUEST, not just the origin string, because one of the three
// cases below is a fact about the pair: whether the Origin the browser sent
// is this very server.
app.use(cors((req, callback) => {
  const origin = req.headers.origin;

  // SAME ORIGIN. The page was served by this app (SERVE_CLIENT=1) and is
  // calling this app's own API, so the browser's Origin is this request's
  // own host. This is not a cross-origin request at all - CORS has nothing
  // to decide - and it must not depend on the deployment remembering to
  // list its own address in ALLOWED_ORIGIN.
  //
  // It needs checking explicitly because "no Origin header" is NOT the same
  // question as "same origin": a browser omits Origin on a same-origin GET
  // but SENDS it on every POST, same-origin included. Reading the first as
  // the second is what broke signing in - POST /api/auth/login from the
  // page this server had just served was refused as a foreign origin, and
  // the thrown error surfaced as a 500.
  //
  // Host is client-supplied, which costs nothing here: a non-browser client
  // can already reach the API by sending no Origin at all (the case below),
  // so a forged Host/Origin pair buys no access it did not have. What CORS
  // actually protects - a REAL browser carrying somebody's session to a
  // third-party page - is unaffected, because a browser sets Origin itself
  // and will not claim this host for a page served from another.
  const host = req.headers.host;
  const sameOrigin = !!origin && !!host
    && (origin === 'http://' + host || origin === 'https://' + host);

  // NO ORIGIN: curl, a server-to-server caller, a health check. Unchanged.
  // ALLOWLISTED: a front end served from somewhere else (the 5500 dev
  // server, or whatever ALLOWED_ORIGIN names in a deployment). Unchanged.
  if (!origin || sameOrigin || ALLOWED_ORIGINS.includes(origin)) {
    return callback(null, { origin: true });
  }
  callback(new Error('Origin not allowed: ' + origin));
}));
// One route sends a whole workbook's rows up to be written as .xlsx, which
// is legitimately larger than the 100kb express.json() allows by default.
// That route parses its own body with its own limit (see routes/reports.js),
// so the global parser has to step aside for it — raising the limit here
// instead would hand every other endpoint in the API the same 25mb budget
// for no reason.
// The two document scanners are here for the same reason: when the client
// sends a file base64 inside JSON (the transport that gets past the host's
// edge - see services/scanUpload.js), the body is far larger than 100kb.
// Each route parses its own with its own limit.
const parseJson = express.json();
const OWN_JSON_PARSER = new Set([
  '/api/reports/workbook',
  '/api/invoice-read',
  '/api/bill-read'
]);
app.use((req, res, next) =>
  (OWN_JSON_PARSER.has(req.path) ? next() : parseJson(req, res, next)));

// Gentle, general defense-in-depth across the whole API. A much tighter
// limit specifically on login/register/forgot-password (the genuinely
// brute-forceable endpoints) lives in routes/auth.js itself — NOT here,
// because a blanket limit on the whole /api/auth/* prefix would also
// throttle GET /api/auth/me, which fires on every single authenticated
// page load and would lock normal users out after a few page visits.
// `message` is given explicitly because express-rate-limit's default 429
// body is PLAIN TEXT — which would be the one response in the whole API
// that isn't { error: { message, code } }, so js/apiClient.js's
// res.json() would fail on it and the user would see a bare
// "Request failed (429)" instead of being told to wait. The RateLimit-*
// / Retry-After headers (standardHeaders) are what the browser reads to
// say HOW long.
// The ceiling is overridable by env, exactly as the Gemini scan limiter in
// services/scanUpload.js is, and for the same reason: a figure tuned for one
// person clicking around is wrong for a machine. 600 in 15 minutes is ample
// for any human session and is what production runs; the browser end-to-end
// suite makes several hundred calls a minute against a server it starts
// itself, and was tripping this limit partway through - after which every
// page it opened got a 429 and failed for a reason that had nothing to do
// with what was being tested. The DEFAULT IS UNCHANGED, so production
// behaviour is identical unless the variable is deliberately set.
app.use('/api', rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.API_RATE_LIMIT) || 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: 'Too many requests — please wait a moment and try again.', code: 'rate_limited' } }
}));

// ── Authority, once, for every authenticated API route ──────────────
//
// Each router below already applies requireAuth itself. What it cannot do
// is decide WHOSE data the request operates in or WHETHER the caller may,
// because that has to happen before the router's own routes match. So it
// happens here, in one place, for everything under /api except the two
// surfaces that must not have it:
//
//   /api/auth    - signing in happens before there is an account to load,
//                  and /auth/me and /auth/change-password load it
//                  themselves so they can report and repair their own state.
//   /api/verify  - deliberately public: a QR on a document handed to a
//                  customer or a tax officer, neither of whom has a login.
//
// The four steps, in this order and for a reason:
//
//   requireAuth           is the token ours, and who does it claim to be
//   loadAccount           who is that really, are they still allowed in,
//                         has their session been revoked, whose data is it
//   enforceModuleAccess   may this account use THIS endpoint, this way
//   actAsAccountOwner     the substitution described below
//
// actAsAccountOwner sets req.userId to the account owner and keeps the real
// caller in req.actorUserId. Every one of the ~300 ownership clauses in the
// routers below reads req.userId as the tenant key, and they are correct
// unchanged once it holds the employer's id - which is what an employee
// working in their employer's books means. Rewriting them individually
// would be three hundred chances to miss one, and a missed one is a
// cross-account leak. One assignment, in the open, is the smaller risk.
//
// It is deliberately AFTER enforceModuleAccess: permission is decided on
// the real caller, never on the account they are acting as.
const PUBLIC_API = /^\/(auth|verify)(\/|$)/;
app.use('/api', (req, res, next) => {
  if (PUBLIC_API.test(req.path)) return next();
  requireAuth(req, res, (err) => {
    if (err) return next(err);
    loadAccount(req, res, (err2) => {
      if (err2) return next(err2);
      enforceModuleAccess(req, res, (err3) => {
        if (err3) return next(err3);
        actAsAccountOwner(req, res, next);
      });
    });
  });
});

app.use('/api/auth', authRoutes);
// Admin-only inside the router as well as by the registry above, because
// two independent gates on employee management is the right number.
app.use('/api/employees', employeeRoutes);
// Mounted at its own sub-path, not bare /api — backupRoutes applies
// requireAuth to every path under wherever it's mounted (router.use with
// no path arg), so mounting it at bare /api would gate every OTHER /api/*
// route behind it too, regardless of registration order.
app.use('/api/backup', backupRoutes);
app.use('/api/invoices', invoiceRoutes);
// Vouchers and self invoices (Phase 2, Module 4B-impl) — their own
// namespace, so nothing about /api/invoices changes.
app.use('/api/documents', documentRoutes);
app.use('/api/purchases', purchaseRoutes);
// Purchase orders. An order moves no stock; the receive path inside this
// router writes a purchase and posts THAT through the existing ledger.
app.use('/api/purchase-orders', purchaseOrderRoutes);
// Shares the /api/payments prefix with the generic router's plain
// payments-table CRUD (still used for read-only ledger listing) —
// no collision since these routes are all multi-segment
// (/:type/:invoiceId/record etc.), never the bare path the generic
// router's GET/POST/PATCH/DELETE operate on.
app.use('/api/payments', paymentsRoutes);
// Shares the /api/sales_returns prefix with the generic router's plain
// sales_returns-table CRUD, same reasoning as /api/purchases above —
// these routes are all multi-segment (/save-with-items, /:id/cascade-*),
// never the bare path the generic router's own routes use.
app.use('/api/sales_returns', salesReturnRoutes);
// Shares the /api/cdn_notes prefix with the generic router's plain
// cdn_notes-table CRUD the same way: /save-with-items is the one path that
// writes a note together with the products it applies to, and it is never
// the bare path the generic router's own routes use.
app.use('/api/cdn_notes', cdnNoteRoutes);
app.use('/api/purchase_notes', purchaseNoteRoutes);
app.use('/api/uploads', uploadRoutes);
// Stock reporting plus the two manual movement entries (opening balance,
// adjustment). Every route is requireAuth-d inside the router and scoped
// to req.userId. Document-driven stock still moves in invoices/purchases/
// sales-returns; nothing of that is duplicated here.
app.use('/api/stock', stockRoutes);
// Report exports assembled in Postgres rather than the browser — see
// routes/reports.js. requireAuth'd inside the router, like stockRoutes.
app.use('/api/reports', reportsRoutes);
// Per-company proxy — see routes/product-sync.js header. requireAuth'd
// internally (every sub-route), so mounted the same bare way as
// uploadRoutes above.
app.use('/api/product-sync', productSyncRoutes);
// Purchase Bill Scanner — reads an uploaded bill via Gemini and returns
// structured JSON for the Purchase Entry form to propose. Holds the
// Gemini key server-side; cannot write to the database. requireAuth'd
// internally, so mounted the same bare way as uploadRoutes above.
app.use('/api/bill-read', billScanRoutes);
// Customer Invoice Scanner — same shape as bill-scan above, but returns
// a LIST of invoices (one upload can hold several) for the user to pick
// from. Shares the Gemini client, upload plumbing and sanitisers with
// it; also cannot write to the database.
app.use('/api/invoice-read', invoiceScanRoutes);
// GSTIN lookup against the public taxpayer register. Holds the Appyflow
// secret server-side for the same reason bill-scan holds the Gemini key,
// and like it cannot write to the database. requireAuth'd internally.
app.use('/api/gst', gstVerifyRoutes);
// PUBLIC - the only router here without requireAuth. It answers the QR
// printed on invoices, which is read by customers, transporters and tax
// officers who have no login. It is read-only, returns a fixed list of
// fields already printed on the document they are holding, and is covered
// by the /api rate limiter mounted above. See routes/verify.js.
app.use('/api/verify', verifyRoutes);
// Warranty register writes. Mounted BEFORE the generic routes so
// POST /manual and PATCH /:id are served here, while the list read and the
// existing cancel (PATCH with a query filter) still fall through to the
// generic layer below. See routes/warranties.js for why a hand-made record
// stores no invoice_item_id.
app.use('/api/warranties', warrantyRoutes);
// Asset Register writes. Mounted BEFORE the generic routes, which serve
// the register read-only: creating an asset has to draw an AST-#####
// number and land an audit entry in one transaction, and the category,
// vendor and location an asset names have to be proved to belong to this
// tenant. See routes/assets.js.
app.use('/api/assets', assetRoutes);
mountGenericRoutes(app);

// ── Frontend, only where it is deployed beside the API ───
//
// Vercel serves the frontend today and Render serves only the API, so this
// is off unless SERVE_CLIENT=1 — both keep behaving exactly as they do now.
// Hostinger runs one process for both, and sets the flag.
//
// Hostinger's deploy root is server/, so nothing above it exists at
// runtime. server/public/ holds the pages and client/ for that reason.
//
// Serving public/ is safe by structure rather than by pattern: it is a
// sibling of src/, db/ and .env, and express.static cannot reach a
// sibling — so no backend file is publishable through it at all.
//
// Every href and src in the HTML is relative (no leading slash), so the
// pages need no change to be served from here: /client/* resolves inside
// public/, and /shared/* is mapped below.
// A deploy can change which scripts a page pulls in. A browser holding the
// previous HTML then runs the old markup against the new assets and misses a
// <script> that only the new page lists - which is exactly how a missing PDF
// helper survived a deploy and looked like a code bug. So HTML is revalidated
// on every load: no-cache still stores the copy but revalidates before
// reusing it, and express.static's ETag/Last-Modified turn that check into
// a cheap 304 rather than a full re-download.
//
// The assets the page references are deliberately left alone. They carry
// ?v=NN, so the query IS their cache key - a changed asset arrives under a
// URL nothing has cached, and an unchanged one stays cacheable at the CDN.
// ── Content-Security-Policy for the PAGES ──────────
//
// helmet's default policy is written for an API: `script-src 'self'` and
// `script-src-attr 'none'`. These pages are classic multi-page HTML and
// break both rules by design — every page boots from a small inline
// <script>, controls carry inline onclick/onchange/oninput, and three
// libraries load from a CDN. Under the default policy the pages render and
// then do nothing: the Invoice State dropdown stays empty because the
// bootstrap that fills it never executes.
//
// So the policy is relaxed to describe what this frontend actually is, and
// ONLY for the frontend. It is applied through express.static's setHeaders,
// which runs solely for files served off disk — every /api response keeps
// helmet's default policy untouched, because those responses never reach
// this function.
//
// Built from helmet's own defaults so the directives we are NOT changing
// cannot drift from it, and the two CDN hosts are named rather than opening
// script-src to https:. The honest cost: 'unsafe-inline' means an injected
// <script> or handler would run, so the app's existing output escaping
// (escItemHtml/escHtmlAttr) is what carries XSS defence on these pages —
// removing the inline handlers would be the way to earn the stricter policy
// back, and that is a refactor across 34 pages, not a header change.
const FRONTEND_CSP = (() => {
  const d = { ...helmet.contentSecurityPolicy.getDefaultDirectives() };
  d['script-src'] = ["'self'", "'unsafe-inline'",
    'https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net'];
  d['script-src-attr'] = ["'unsafe-inline'"];
  return Object.entries(d)
    .map(([name, values]) => (values.length ? `${name} ${values.join(' ')}` : name))
    .join(';');
})();

function cacheControlForStatic(res, filePath) {
  if (filePath.endsWith('.html')) {
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    // Replaces the header helmet set earlier in the chain, for this response
    // only. Set on the HTML because a document's own policy is what governs
    // the inline scripts and handlers inside it.
    res.setHeader('Content-Security-Policy', FRONTEND_CSP);
  }
}

if (process.env.SERVE_CLIENT === '1') {
  app.use(express.static(path.join(__dirname, '..', 'public'), { setHeaders: cacheControlForStatic }));
  // The browser loads the same district and return-rule files the API
  // validates against, so both are served from the one copy in server/
  // rather than a second one inside public/.
  app.use('/shared', express.static(path.join(__dirname, '..', 'shared'), { setHeaders: cacheControlForStatic }));
}

// Any /api/* path that no route above claimed. Without this Express
// falls through to its own HTML 404 page, which the browser's
// res.json() can't parse — so a typo'd endpoint surfaced as a confusing
// "Request failed (404)" instead of naming the path.
app.use('/api', (req, res) => {
  res.status(404).json({
    error: { message: `No such endpoint: ${req.method} ${req.originalUrl}`, code: 'not_found' }
  });
});

// Must be mounted last — Express only routes an error to this once no
// earlier route/middleware has already sent a response.
app.use(errorHandler);

// Last-resort guards. asyncRoute covers every route handler, but a
// rejection raised OUTSIDE a request (a background scan job in
// services/scanJobs.js, a pool-level error, a stray timer) has no
// request to fail and would otherwise either kill the process on a
// modern Node or vanish silently. Logged, not swallowed — and
// deliberately NOT exited on, because dropping the process would take
// every in-flight invoice save down with it.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err && err.stack ? err.stack : err);
});

// Reports schema drift at boot — it does NOT apply anything.
//
// Migrations run as their own deploy step (`npm run migrate`), never on
// startup: this service is a single free-tier instance that spins down on
// idle, so boot happens often and unattended, and a migration failing there
// would take the API down in a restart loop with no operator watching. See
// db/MIGRATIONS.md.
//
// But a silent drift is what caused three production incidents, so boot is
// where it gets said out loud. Advisory only — the server still starts,
// because refusing to boot would turn "some writes fail" into "nothing
// works", and the operator needs the app up to diagnose it.
function reportPendingMigrations() {
  const { run } = require('./db/migrator');
  const pool = require('./config/pool');
  const lines = [];
  run(pool, { mode: 'status', log: (l) => lines.push(l) })
    .then((r) => {
      if (r.pending.length) {
        console.warn('  ' + '!'.repeat(64));
        console.warn(`  !! ${r.pending.length} PENDING MIGRATION(S) — this database is behind the code`);
        r.pending.forEach((id) => console.warn(`  !!   ${id}`));
        console.warn('  !! Writes touching new columns will fail with 42703 until you run:');
        console.warn('  !!   npm run migrate');
        console.warn('  ' + '!'.repeat(64));
      } else {
        console.log('  Migrations: up to date');
      }
    })
    .catch((err) => {
      // Never fatal. A brand-new database has no schema_migrations table
      // yet, and a permissions problem here must not stop the API serving.
      console.warn(`  Migrations: could not be checked (${err.message})`);
    });
}

app.listen(PORT, () => {
  console.log(`GST Billing backend listening on http://localhost:${PORT}`);
  console.log(`  Database: ${process.env.DATABASE_URL ? 'configured' : 'NOT CONFIGURED'}`);
  console.log(`  Allowed origins: ${ALLOWED_ORIGINS.join(', ')} (plus this server's own origin)`);
  reportPendingMigrations();
});
