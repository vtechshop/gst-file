// Product Sync — per-company Product Master mirror.
//
// Every registered account represents a different company, each with
// its own website and product catalog. This router looks up the
// LOGGED-IN user's own product_api_url/product_api_key from their
// profiles row (never a process-wide env var) and proxies to that
// company's product API only. The frontend (js/product-sync.js) never
// sees product_api_key — it only ever calls this server, over CORS
// restricted to ALLOWED_ORIGIN, with its own JWT attached.
//
// product_api_key never round-trips back to the browser once saved:
// GET /config reports only whether one is set (has_key), never its
// value. PATCH /config only overwrites it when a new non-empty value
// is sent, or clears it when clear_key is explicitly true.
const express = require('express');
const pool = require('../config/pool');
const { requireAuth } = require('../middleware/auth');
const { asyncRoute } = require('../middleware/errorHandler');

const router = express.Router();
router.use(requireAuth);

const WEBSITE_PRODUCT_PAGE_SIZE = parseInt(process.env.WEBSITE_PRODUCT_PAGE_SIZE) || 50;
const WEBSITE_PRODUCT_MAX_PAGES = parseInt(process.env.WEBSITE_PRODUCT_MAX_PAGES) || 50; // safety cap

router.get('/config', asyncRoute(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT product_api_url, (product_api_key IS NOT NULL AND product_api_key <> \'\') AS has_key FROM profiles WHERE id = $1',
    [req.userId]
  );
  const row = rows[0] || { product_api_url: null, has_key: false };
  res.json({ product_api_url: row.product_api_url || '', has_key: !!row.has_key });
}));

// Is this actually a URL we could fetch?
//
// Checked on the way IN, because the alternative is finding out days later
// at the other end of the system. A product API key was once pasted into
// this field; it stored fine, and the failure surfaced only when Sync Now
// built `<the key>?page=1&limit=50`, fetch() rejected it, and the user was
// told "502 upstream_failed" — a message about the supplier's API, for a
// value that never reached it. A credential also has no business sitting
// in this column: unlike product_api_key it IS returned to the browser by
// GET /config, so a key stored here is a key published.
//
// Blank stays valid. Clearing the field is how a company turns Product
// Sync off, and refusing it would make that impossible.
function validateProductApiUrl(value) {
  const raw = (value == null ? '' : String(value)).trim();
  if (!raw) return null;                    // clearing — allowed, no error

  let parsed;
  try { parsed = new URL(raw); } catch { return 'Product API URL must be a valid HTTP/HTTPS URL.'; }

  // Only the two schemes the sync can actually fetch. This is what rejects
  // a bare credential such as "vt_live_…": it has no scheme at all, so it
  // never parses in the first place.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'Product API URL must be a valid HTTP/HTTPS URL.';
  }
  if (!parsed.hostname) return 'Product API URL must be a valid HTTP/HTTPS URL.';
  return null;
}

router.patch('/config', asyncRoute(async (req, res) => {
  const { product_api_url, product_api_key, clear_key } = req.body;

  // Rejected before anything is written, so a bad value cannot replace a
  // working one. The message names the field and never echoes the value —
  // the value may be the credential that should not have been sent.
  if (product_api_url !== undefined) {
    const problem = validateProductApiUrl(product_api_url);
    if (problem) { const e = new Error(problem); e.status = 400; e.expose = true; e.code = 'invalid_url'; throw e; }
  }

  const sets = [];
  const values = [];
  if (product_api_url !== undefined) { sets.push(`product_api_url = $${sets.length + 1}`); values.push(product_api_url || null); }
  if (clear_key === true) { sets.push(`product_api_key = $${sets.length + 1}`); values.push(null); }
  else if (product_api_key) { sets.push(`product_api_key = $${sets.length + 1}`); values.push(product_api_key); }

  if (!sets.length) { const e = new Error('No fields to update.'); e.status = 400; e.expose = true; throw e; }

  values.push(req.userId);
  await pool.query(`UPDATE profiles SET ${sets.join(',')} WHERE id = $${values.length}`, values);
  res.json({ ok: true });
}));

// The actual sync fetch — walks the calling company's own product API,
// exactly as the old global-config version did, just parameterized per
// request instead of per process.
router.get('/', asyncRoute(async (req, res) => {
  const { rows } = await pool.query('SELECT product_api_url, product_api_key FROM profiles WHERE id = $1', [req.userId]);
  const profile = rows[0];
  const apiUrl = profile?.product_api_url;
  // Every error body below is the API-wide { error: { message, code } }
  // shape. They used to be a bare { error: '<string>' }, which was the
  // only place in the API that broke that contract — and it broke it
  // invisibly, because js/apiClient.js builds its thrown error by
  // SPREADING body.error: spreading a string yields {0:'P',1:'r',…} with
  // no `message` at all, so any caller reaching these through apiFetch
  // would have shown the user "Error: undefined".
  if (!apiUrl) {
    return res.status(503).json({
      error: {
        message: 'Product Sync is not configured for your company yet — set your Product API URL in Business Profile.',
        code: 'not_configured'
      }
    });
  }

  try {
    const headers = { Accept: 'application/json' };
    if (profile.product_api_key) headers.Authorization = `Bearer ${profile.product_api_key}`;

    const allItems = [];
    let page = 1;
    let expectedTotal = null;

    while (page <= WEBSITE_PRODUCT_MAX_PAGES) {
      const sep = apiUrl.includes('?') ? '&' : '?';
      const pageUrl = `${apiUrl}${sep}page=${page}&limit=${WEBSITE_PRODUCT_PAGE_SIZE}`;
      const upstream = await fetch(pageUrl, { headers });
      if (!upstream.ok) {
        return res.status(502).json({
          error: {
            message: `Your website's product API returned HTTP ${upstream.status}.`,
            code: 'upstream_failed'
          }
        });
      }

      const payload = await upstream.json();
      const items = Array.isArray(payload) ? payload : (payload.data || payload.products || []);
      if (!Array.isArray(items)) {
        return res.status(502).json({
          error: {
            message: "Unexpected response shape from your website's product API.",
            code: 'upstream_failed'
          }
        });
      }
      allItems.push(...items);

      const meta = Array.isArray(payload) ? null : payload.meta;
      if (!meta || items.length === 0) break;
      if (meta.total !== undefined) expectedTotal = meta.total;
      if (items.length < WEBSITE_PRODUCT_PAGE_SIZE) break;
      if (expectedTotal !== null && allItems.length >= expectedTotal) break;
      page++;
    }

    res.json({ products: allItems, meta: { total: allItems.length, pagesFetched: page } });
  } catch (err) {
    // Logged server-side only — nothing about the key or the failure is
    // leaked to the client beyond a generic message. The frontend's
    // existing fallback logic (js/product-sync.js) already keeps using
    // its last-synced product data on any error here.
    console.error('Product sync failed for user', req.userId, ':', err);
    res.status(502).json({
      error: { message: "Could not reach your website's product API.", code: 'upstream_failed' }
    });
  }
}));

// The router stays the default export so app.js is unchanged; the URL rule
// is attached so it can be tested directly, without standing up a server
// and a database to prove that a credential is not a URL.
module.exports = router;
module.exports.validateProductApiUrl = validateProductApiUrl;
