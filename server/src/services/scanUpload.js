// =============================================
// Upload plumbing shared by both document scanners: the size cap, the
// multer instance, the money-spending rate limit, and the one-line-per-
// scan log.
//
// Kept together because these four are the parts that must stay
// identical between scanners — a limit that applies to bills but not
// invoices would just be a hole. Only the accepted MIME list differs,
// so that is the parameter.
// =============================================
const multer = require('multer');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const MAX_SCAN_BYTES = 10 * 1024 * 1024;
const MAX_FILES = parseInt(process.env.GEMINI_SCAN_MAX_FILES) || 10;

// Tighter than the global /api limiter (600 per 15 min), because every
// call downstream of this costs real money at Google. A human scanning
// documents one at a time never comes close; a runaway loop or a stolen
// token hits it almost immediately.
function makeScanLimiter(what) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max: parseInt(process.env.GEMINI_SCAN_LIMIT) || 30,
    standardHeaders: true,
    legacyHeaders: false,
    // requireAuth runs first, so req.userId is always present in
    // practice; the IP fallback goes through ipKeyGenerator because a
    // raw req.ip would let an IPv6 client hop addresses within its own
    // /64 and evade the limit entirely.
    keyGenerator: req => req.userId || ipKeyGenerator(req.ip),
    message: { error: { message: `Too many ${what} scans in a short time. Please wait a few minutes.` } }
  });
}

function makeUploader(acceptedMime) {
  return multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_SCAN_BYTES, files: MAX_FILES },
    fileFilter: (req, file, cb) => cb(null, acceptedMime.includes(file.mimetype))
  });
}

// -- The same upload, carried as JSON --------------------------------
//
// WHY THIS EXISTS. The production host's edge (LiteSpeed/hcdn) refuses a
// multipart/form-data POST to either scanner with a generic HTML 403,
// before the request reaches this process at all. It was proven to be the
// edge and not this application: a signed-in POST to the same route with
// no body is answered normally by us (400, our JSON), and attaching a file
// turns the identical request into an HTML 403 carrying no requestId. The
// same multipart upload sent unauthenticated also reaches us. Meanwhile a
// JSON body of 20 MB passes the edge untouched on both scanner paths.
//
// So the files travel base64 inside JSON instead. This is a transport
// change and nothing else: every limit, the MIME allowlist, the rate
// limiter and the handler downstream are shared with the multipart path,
// which is left in place. If the host fixes the rule, removing this costs
// one branch in each route.
//
// NOT A SECURITY RELAXATION. Every check multer performs is performed here
// too, before any buffer is handed on: file count, per-file size, and the
// declared MIME type against the same allowlist.
const BASE64_OVERHEAD = 4 / 3;

// Headroom for base64 inflation and the JSON envelope, so a request that is
// legal by our own rules is never rejected by the body parser first.
// Derived from the real limits rather than guessed at.
const MAX_SCAN_JSON_BYTES = Math.ceil(MAX_SCAN_BYTES * MAX_FILES * BASE64_OVERHEAD) + 64 * 1024;

// Turns the JSON envelope into exactly what multer would have produced, so
// that the handler downstream cannot tell the two transports apart.
function filesFromJsonBody(body, acceptedMime) {
  const list = body && Array.isArray(body.files) ? body.files : null;
  if (!list) {
    const e = new Error('Upload a PDF, image, CSV or Excel file.');
    e.status = 400; e.expose = true; throw e;
  }
  if (list.length > MAX_FILES) {
    const e = new Error(`Please upload at most ${MAX_FILES} files at a time.`);
    e.status = 400; e.expose = true; throw e;
  }
  return list.map(f => {
    const mimetype = String((f && f.type) || '');
    if (!acceptedMime.includes(mimetype)) {
      const e = new Error('That file type cannot be scanned.');
      e.status = 400; e.expose = true; throw e;
    }
    // Buffer.from ignores characters outside the base64 alphabet rather
    // than throwing, so a malformed payload becomes a SHORT BUFFER, not an
    // exception. That is why the size check below is on the decoded length
    // and never on the string we were handed.
    const buffer = Buffer.from(String((f && f.data) || ''), 'base64');
    if (!buffer.length) {
      const e = new Error('One of those files arrived empty.');
      e.status = 400; e.expose = true; throw e;
    }
    if (buffer.length > MAX_SCAN_BYTES) {
      const e = new Error('One of those files is over 10 MB - please use smaller files.');
      e.status = 400; e.expose = true; throw e;
    }
    return {
      originalname: String((f && f.name) || 'upload').slice(0, 200),
      mimetype,
      buffer,
      size: buffer.length
    };
  });
}

// True when the client chose the JSON transport for this request.
function isJsonUpload(req) {
  return /^application\/json\b/i.test(req.headers['content-type'] || '');
}

// One line per scan: how long it took, which model, and whether it
// worked. Enough to answer "is the scanner slow / failing / which model
// is production actually on" from the Render logs without turning on
// anything heavier. Deliberately records no document content — only
// each file's type and size, never its bytes or anything extracted
// from it.
function logScan(label, req, model, started, outcome, extra = '') {
  const ms = Date.now() - started;
  const files = req.files || (req.file ? [req.file] : []);
  const desc = files.length
    ? files.map(f => `${Math.round(f.size / 1024)}KB ${f.mimetype}`).join(',')
    : 'no-file';
  console.log(`[${label}] user=${req.userId} model=${model} ${desc} ${ms}ms ${outcome}${extra ? ' ' + extra : ''}`);
}

module.exports = {
  MAX_SCAN_BYTES, MAX_FILES, MAX_SCAN_JSON_BYTES,
  makeScanLimiter, makeUploader, logScan, filesFromJsonBody, isJsonUpload
};
