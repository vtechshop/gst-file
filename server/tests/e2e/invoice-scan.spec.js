// The invoice scanner, in a real browser, against a real server.
//
// Production answers POST /api/invoice-read with a 403 whose body is the
// host's HTML error page rather than this application's JSON. Nothing in
// the node:test suites can tell whether that refusal belongs to the app
// or to the edge in front of it, because none of them make the request a
// browser actually makes: a real <input type="file">, a real multipart
// body, a real session.
//
// These specs do make it, locally, where there is no WAF. What they are
// for is the half of the question that IS answerable here:
//
//   • does picking a file reach POST /api/invoice-read at all,
//   • does the request carry the Authorization header and the `files`
//     field the route expects,
//   • does the gate let it through, and
//   • if it fails, does it fail as the APPLICATION (JSON with a code) or
//     as something else?
//
// A pass here does not mean production works. It means the application is
// not the thing refusing, which is exactly what has to be established
// before asking the host to look at their rules.
//
// GEMINI_API_KEY is deliberately NOT required: without it the route
// answers 503 'not configured', which still proves the request arrived.
// What must never appear is 403, or 404 from the rename.
const { test, expect, seededState } = require('./fixtures');

const SCAN_PATH = '/api/invoice-read';
const OLD_PATH = '/api/invoice-scan';

// A minimal but structurally real PDF. Small on purpose: this suite is
// about routing and authority, not about what Gemini can read.
const TINY_PDF = Buffer.from(
  '%PDF-1.4\n'
  + '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n'
  + '2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\n'
  + 'trailer<</Root 1 0 R>>\n%%EOF\n', 'utf8');

// The page's API calls are kept inside the harness by
// confineApiToHarness() in fixtures.js, which the shared `page` fixture
// applies to every spec - config.js hard-codes http://localhost:4000/api
// for any local-dev hostname, and this harness is on a random port. The
// request the page composes - its method, headers, multipart body and
// path - is untouched, which is the part these specs are about.

async function openInvoice(page) {
  await page.goto(seededState().baseURL + '/invoice.html', { waitUntil: 'domcontentloaded' });
  // The scanner's input is the thing under test; waiting for it is how we
  // know the page's scripts ran rather than merely arrived.
  await expect(page.locator('#invScanInput')).toBeAttached();
  return page;
}

// Records every scan request and its response, so a spec can assert on
// what went out AND what came back.
function recordScan(page) {
  const calls = [];
  page.on('request', req => {
    const u = req.url();
    if (u.includes('/invoice-read') || u.includes('/invoice-scan')) {
      calls.push({
        url: u,
        method: req.method(),
        auth: (req.headers()['authorization'] || '').slice(0, 7),
        contentType: req.headers()['content-type'] || '',
        post: req.postData() || ''
      });
    }
  });
  const responses = [];
  page.on('response', async res => {
    const u = res.url();
    if (u.includes('/invoice-read') || u.includes('/invoice-scan')) {
      let body = '';
      try { body = (await res.text()).slice(0, 400); } catch { /* already gone */ }
      responses.push({ url: u, status: res.status(), method: res.request().method(),
        contentType: res.headers()['content-type'] || '', body });
    }
  });
  return { calls, responses };
}

async function uploadOne(page) {
  await page.locator('#invScanInput').setInputFiles({
    name: 'supplier-bill.pdf', mimeType: 'application/pdf', buffer: TINY_PDF
  });
}

test.describe('Invoice scanner - the request the browser really makes', () => {

  test('IE1 picking a file posts the file as JSON to /api/invoice-read, authenticated', async ({ page }) => {
    const rec = recordScan(page);
    await openInvoice(page);
    await uploadOne(page);

    // Waits for the POST specifically, not for any recorded call. The page
    // also issues a GET for jobs/active, which satisfied a bare
    // calls.length check instantly and let this run before the upload had
    // gone out at all - a race that only showed up once the client began
    // reading the file into base64, which puts a FileReader turn between
    // the change handler and the fetch.
    await expect.poll(() => rec.calls.filter(c => c.method === 'POST').length,
      { timeout: 20000 }).toBeGreaterThan(0);

    const post = rec.calls.find(c => c.method === 'POST');
    expect(post, 'the page posted the file somewhere').toBeTruthy();

    expect(post.url, 'posts to the renamed path').toContain(SCAN_PATH);
    expect(post.url, 'and never to the retired one').not.toContain(OLD_PATH);
    expect(post.auth, 'carries the bearer token').toBe('Bearer ');

    // NOT multipart, deliberately. The production host's edge refuses a
    // multipart POST to this route with an HTML 403 that never reaches the
    // application, while a JSON body passes untouched, so the file travels
    // base64 inside JSON instead. If this ever reverts to multipart the
    // scanner breaks in production and nowhere else - which is exactly the
    // failure this assertion exists to catch.
    expect(post.contentType, 'as JSON, not multipart').toMatch(/^application\/json/);
    expect(post.contentType, 'never multipart - the host blocks it')
      .not.toMatch(/multipart/);

    const sent = JSON.parse(post.post);
    expect(Array.isArray(sent.files), 'an array of files').toBe(true);
    expect(sent.files.length, 'the one file picked').toBe(1);
    expect(sent.files[0].name, 'carries its real name').toBeTruthy();
    expect(sent.files[0].type, 'and its declared type').toBeTruthy();
    expect(sent.files[0].data, 'base64, not raw bytes').toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  test('IE2 the request reaches the route - it is not refused by the gate', async ({ page }) => {
    const rec = recordScan(page);
    await openInvoice(page);
    await uploadOne(page);

    await expect.poll(() => rec.responses.filter(r => r.method === 'POST').length,
      { timeout: 20000 }).toBeGreaterThan(0);

    const res = rec.responses.find(r => r.method === 'POST');
    expect(res, 'the upload itself answered').toBeTruthy();

    // This is the assertion the whole file exists for.
    expect(res.status, `the application must not refuse this request `
      + `(got ${res.status}: ${res.body})`).not.toBe(403);
    expect(res.status, 'and the renamed route must exist').not.toBe(404);

    // 202 = the job started. 503 = the route ran but GEMINI_API_KEY is not
    // set in this environment. 400 = the route ran and disliked the file.
    // All three mean the request arrived, which is the point.
    expect([202, 400, 503], `unexpected status ${res.status}: ${res.body}`)
      .toContain(res.status);
  });

  test('IE3 whatever the answer is, it is this application speaking', async ({ page }) => {
    // The production symptom is a 403 whose body is HTML with no `code` and
    // no `requestId`. Here the answer must be the app's own JSON envelope -
    // that contrast is the evidence that production's refusal is not ours.
    const rec = recordScan(page);
    await openInvoice(page);
    await uploadOne(page);

    await expect.poll(() => rec.responses.filter(r => r.method === 'POST').length,
      { timeout: 20000 }).toBeGreaterThan(0);

    const res = rec.responses.find(r => r.method === 'POST');
    expect(res.contentType, 'JSON, never an HTML error page').toContain('application/json');
    expect(res.body, 'not the host\'s error page').not.toContain('Access to this resource');

    const parsed = JSON.parse(res.body);
    if (res.status >= 400) {
      expect(parsed.error, 'an error carries the app\'s envelope').toBeTruthy();
      expect(typeof parsed.error.message, 'with a readable message').toBe('string');
    } else {
      expect(typeof parsed.jobId, 'a started scan carries its job id').toBe('string');
    }
  });

  test('IE4 the page reports the real failure, not a session problem', async ({ page }) => {
    // apiClient classifies 401/403 as a dead session and signs the user out.
    // A scan that fails for any other reason must not do that - the user
    // keeps their draft invoice.
    const rec = recordScan(page);
    await openInvoice(page);
    await uploadOne(page);

    await expect.poll(() => rec.responses.filter(r => r.method === 'POST').length,
      { timeout: 20000 }).toBeGreaterThan(0);

    // Still signed in: the token survived whatever the scan answered.
    const token = await page.evaluate(() => localStorage.getItem('gst_jwt'));
    expect(token, 'the session is intact after a failed scan').toBeTruthy();
    await expect(page).toHaveURL(/invoice\.html/);
  });
});
