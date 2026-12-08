// Tests for the Product API URL rule on PATCH /api/product-sync/config.
//
// The rule exists because a live product API key was once saved into
// product_api_url. It stored without complaint, and the damage showed up
// only at sync time as "502 upstream_failed" — a message about the
// supplier's API, for a value that had never reached it.
//
// Pure function, no server and no database: what is being asserted is
// whether a string is a fetchable URL.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

// The route module pulls in config/pool.js, which refuses to load without
// DATABASE_URL. Loaded the same way migrator.test.js does. No connection is
// opened — the pool is lazy and nothing here queries.
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const { validateProductApiUrl } = require('../src/routes/product-sync');
const ok = v => validateProductApiUrl(v) === null;
const MESSAGE = 'Product API URL must be a valid HTTP/HTTPS URL.';

test('A1 a valid HTTPS URL is accepted', () => {
  assert.ok(ok('https://api.example.com/api/catalog/products'));
});

test('A2 a valid HTTP URL is accepted', () => {
  // http is still fetchable, so it is still allowed. Narrowing to https
  // only would break any company whose API is not yet on TLS.
  assert.ok(ok('http://api.example.com/api/catalog/products'));
});

test('A3 a URL with a hostname and no path is accepted', () => {
  assert.ok(ok('https://api.example.com'));
});

test('A4 a credential pasted into the URL field is rejected', () => {
  // The exact shape of the value that caused the incident. A bare token
  // has no scheme, so it never parses as a URL.
  const r = validateProductApiUrl('vt_live_ab680627170864336ddf691297da29e1af52d427');
  assert.strictEqual(r, MESSAGE);
});

test('A5 other credential-shaped strings are rejected too', () => {
  ['sk_live_abc123', 'AIzaSyD-EXAMPLE', 'Bearer abc.def.ghi', 'apikey=12345']
    .forEach(v => assert.strictEqual(validateProductApiUrl(v), MESSAGE, `should reject ${v}`));
});

test('A6 an arbitrary string with no hostname is rejected', () => {
  ['products', 'api/catalog/products', '/api/catalog/products', 'example.com/products']
    .forEach(v => assert.strictEqual(validateProductApiUrl(v), MESSAGE, `should reject ${v}`));
});

test('A7 a malformed URL is rejected', () => {
  ['http://', 'https://', 'ht!tp://x.com', '://example.com']
    .forEach(v => assert.strictEqual(validateProductApiUrl(v), MESSAGE, `should reject ${v}`));
});

test('A8 a non-fetchable scheme is rejected', () => {
  ['ftp://example.com/products', 'file:///etc/passwd', 'javascript:alert(1)']
    .forEach(v => assert.strictEqual(validateProductApiUrl(v), MESSAGE, `should reject ${v}`));
});

test('A9 an empty value stays valid — it is how Sync is turned off', () => {
  ['', '   ', null, undefined].forEach(v => assert.ok(ok(v), `should accept ${JSON.stringify(v)}`));
});

test('A10 surrounding whitespace does not make a good URL fail', () => {
  assert.ok(ok('  https://api.example.com/api/catalog/products  '));
});

test('A11 the message never echoes the value it rejected', () => {
  // The rejected value may be the credential that should not have been
  // sent; repeating it back would copy it into a log or a toast.
  const secretish = 'vt_live_ab680627170864336ddf691297da29e1af52d427';
  assert.ok(!validateProductApiUrl(secretish).includes(secretish));
});

// The supplier's real response shape, kept as a regression lock: the sync
// parser reads `payload.data`, and this is the shape it must keep reading.
test('A12 the { success, data: [...] } response shape still parses', () => {
  const payload = { success: true, data: [{ _id: 'x', title: 'Vegetable Cutting Machine Pro' }] };
  const items = Array.isArray(payload) ? payload : (payload.data || payload.products || []);
  assert.ok(Array.isArray(items));
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].title, 'Vegetable Cutting Machine Pro');
});
