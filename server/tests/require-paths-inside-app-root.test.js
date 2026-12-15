// Every require under server/ must resolve INSIDE server/.
//
// WHY THIS FILE EXISTS. On 15 December 2026 the live site answered 503 to
// every request - pages, static files and API alike - for about seven
// minutes. One line caused it:
//
//     server/src/services/return-adjustments.js
//     const rules = require('../../../shared/return-adjustment-rules');
//
// Three levels up from src/services/ is the REPOSITORY root. Every other
// module in the server reaches two levels, to server/shared/. On the host
// the application root is server/ and it is started as `node src/app.js`
// from inside it, so nothing above server/ is there at runtime. Node threw
// MODULE_NOT_FOUND while loading routes/invoices.js, the process never
// finished booting, and the edge served 503 for everything.
//
// WHY 2371 PASSING TESTS DID NOT CATCH IT. The suite runs from the
// repository root, where BOTH ../../shared/ and ../../../shared/ resolve -
// the first to server/shared/, the second to shared/. The two files are
// byte-identical mirrors kept in step by `npm run build:public`, so the
// wrong path behaves perfectly on a developer machine and is only ever
// wrong in production. No amount of behavioural testing can see that; it
// is a property of the directory layout, which is what this file checks.
//
// WHAT IS ASSERTED
//   1. Every relative require under server/ resolves to a path inside
//      server/ - the escape that caused the outage.
//   2. Every relative require actually resolves to a file that exists -
//      the same class of boot-time crash, by a different route.
//   3. The specific line from the outage is still correct, named
//      explicitly so the regression is readable years from now.
//   4. The mirrored shared/ modules really are identical, because that
//      equality is the reason the wrong path looks right locally.
//
// READ-ONLY. This file opens no database, starts no server and writes
// nothing. It only reads source files.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SERVER_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(SERVER_ROOT, '..');

// Directories that ship and run on the host. server/public is excluded
// because it holds browser files that node never requires, and server/tests
// because tests legitimately read fixtures from the repository root and do
// not run in production.
const SCANNED = ['src', 'scripts', 'shared'];

// ── Collect the files ────────────────────────────────────────────────
function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      walk(full, out);
    } else if (e.isFile() && e.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

const FILES = SCANNED
  .flatMap((d) => walk(path.join(SERVER_ROOT, d)))
  .sort();

// ── Blank out comments, keep strings ─────────────────────────────────
//
// A require sitting in a commented-out line is not a require, and failing
// the suite over one would be a false alarm. String literals are preserved
// because the require's argument is one. Handles ' " ` // and /* */.
function blankComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (c === '/' && d === '*') {
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      out += '  ';
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i += 1;
      while (i < n) {
        if (src[i] === '\\') { out += src[i] + (src[i + 1] || ''); i += 2; continue; }
        out += src[i];
        if (src[i] === quote) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

// ── Find the relative requires ───────────────────────────────────────
const REQUIRE_RE = /require\(\s*(['"])([^'"\n]+)\1\s*\)/g;

function relativeRequires(file) {
  const src = blankComments(fs.readFileSync(file, 'utf8'));
  const found = [];
  let m;
  REQUIRE_RE.lastIndex = 0;
  while ((m = REQUIRE_RE.exec(src)) !== null) {
    const spec = m[2];
    // Bare package names and node: builtins cannot escape a directory.
    if (!spec.startsWith('.')) continue;
    const line = src.slice(0, m.index).split('\n').length;
    found.push({ spec, line });
  }
  return found;
}

// Node's own resolution order for a relative specifier, enough for this
// codebase: exact file, then .js, .json, then dir/index.js.
function resolveTarget(fromDir, spec) {
  const base = path.resolve(fromDir, spec);
  const candidates = [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch { /* not this one */ }
  }
  return null;
}

function escapesServerRoot(absolute) {
  const rel = path.relative(SERVER_ROOT, absolute);
  return rel.startsWith('..') || path.isAbsolute(rel);
}

const rel = (p) => path.relative(REPO_ROOT, p).split(path.sep).join('/');

// ── The tests ────────────────────────────────────────────────────────

test('RP0 there are server files to scan, and they contain requires', () => {
  assert.ok(FILES.length >= 40,
    `expected to scan at least 40 .js files under server/{${SCANNED.join(',')}}, found ${FILES.length}`);
  const total = FILES.reduce((n, f) => n + relativeRequires(f).length, 0);
  assert.ok(total >= 50,
    `expected at least 50 relative requires across those files, found ${total} - the scanner is probably broken`);
});

test('RP1 no require under server/ escapes the application root', () => {
  const offenders = [];
  for (const file of FILES) {
    for (const { spec, line } of relativeRequires(file)) {
      const target = path.resolve(path.dirname(file), spec);
      if (escapesServerRoot(target)) {
        offenders.push(`${rel(file)}:${line}  require('${spec}')  ->  ${rel(target)}`);
      }
    }
  }
  assert.deepStrictEqual(offenders, [],
    'These requires resolve ABOVE server/, which is the application root on the host.\n' +
    'They work locally because the whole repository is present, and crash the\n' +
    'process at boot in production. Point them at server/ instead:\n\n  ' +
    offenders.join('\n  ') + '\n');
});

test('RP2 every relative require under server/ resolves to a file that exists', () => {
  const missing = [];
  for (const file of FILES) {
    for (const { spec, line } of relativeRequires(file)) {
      if (!resolveTarget(path.dirname(file), spec)) {
        missing.push(`${rel(file)}:${line}  require('${spec}')`);
      }
    }
  }
  assert.deepStrictEqual(missing, [],
    'These requires do not resolve to any file. Node throws MODULE_NOT_FOUND\n' +
    'at load time, which takes the whole process down at boot:\n\n  ' +
    missing.join('\n  ') + '\n');
});

test('RP3 the line that caused the 15 Dec 2026 outage is still correct', () => {
  const file = path.join(SERVER_ROOT, 'src', 'services', 'return-adjustments.js');
  assert.ok(fs.existsSync(file), 'server/src/services/return-adjustments.js is missing');

  const specs = relativeRequires(file).map((r) => r.spec);
  const rules = specs.filter((s) => s.includes('return-adjustment-rules'));
  assert.strictEqual(rules.length, 1,
    `expected exactly one require of the rules module, found ${rules.length}: ${specs.join(', ')}`);

  assert.strictEqual(rules[0], '../../shared/return-adjustment-rules',
    'This must reach server/shared/, not the repository root. Three levels up\n' +
    'is what served 503 on every request on 15 December 2026.');

  const target = resolveTarget(path.dirname(file), rules[0]);
  assert.ok(target, 'the rules module does not resolve at all');
  assert.ok(!escapesServerRoot(target),
    `resolved outside server/: ${rel(target)}`);
});

test('RP4 the shared/ mirrors are identical, which is why a wrong path hides', () => {
  const serverShared = path.join(SERVER_ROOT, 'shared');
  const repoShared = path.join(REPO_ROOT, 'shared');
  if (!fs.existsSync(repoShared)) return; // nothing to mirror

  const names = fs.readdirSync(serverShared).filter((f) => f.endsWith('.js')).sort();
  assert.ok(names.length > 0, 'server/shared/ holds no .js files');

  const differ = [];
  for (const name of names) {
    const a = path.join(serverShared, name);
    const b = path.join(repoShared, name);
    if (!fs.existsSync(b)) { differ.push(`${name}: missing from shared/`); continue; }
    if (fs.readFileSync(a, 'utf8') !== fs.readFileSync(b, 'utf8')) {
      differ.push(`${name}: server/shared/ and shared/ differ`);
    }
  }
  assert.deepStrictEqual(differ, [],
    'The mirrors have drifted. They are kept in step by `npm run build:public`.\n' +
    'While they are identical a wrong require path behaves correctly on a\n' +
    'developer machine, which is exactly how the 15 Dec outage reached\n' +
    'production:\n\n  ' + differ.join('\n  ') + '\n');
});
