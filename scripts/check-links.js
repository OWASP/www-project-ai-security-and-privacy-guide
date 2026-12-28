#!/usr/bin/env node
/**
 * Link checker for the built site (content/ai_exchange/public).
 *
 *   node scripts/check-links.js             internal links, anchors and /go/ redirects (offline, ~1s)
 *   node scripts/check-links.js --external  also checks external URLs (slow, run on a schedule)
 *
 * /go/ links are resolved through the redirects in firebase.json, so a /go/ link
 * fails if it has no redirect or if its redirect points to a missing page or anchor.
 */
const fs = require('fs');
const path = require('path');

const SITE_DIR = path.join(__dirname, '..', 'content/ai_exchange');
const PUBLIC_DIR = path.join(SITE_DIR, 'public');
const ORIGIN = 'https://owaspai.org';
const OWN_HOSTS = new Set(['owaspai.org', 'www.owaspai.org']);
// Pages that are not linked from the site, and build output generated after this check
const SKIP_PAGES = ['/homepage_old/', '/media_old/', '/categories/', '/tags/', '/404.html'];
const SKIP_PATHS = ['/pagefind/'];
// Hosts whose HTTP status says nothing about the link: preconnect-only hosts, and
// MITRE ATLAS, which serves every page (valid or not) with status 404 and renders it in the browser
const SKIP_EXTERNAL_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com', 'atlas.mitre.org']);
// Only statuses that say the page is gone fail the check. Every other error is reported as
// "not verified": sites that block automated requests answer with 403, 999 or even 400
// (ai.facebook.com), and 5xx errors are often temporary.
const GONE_STATUSES = new Set([404, 410]);
// Statuses where retrying with a browser User-Agent helps (some hosts reject bot UAs, while
// others like Wikipedia and ai.facebook.com reject spoofed browser UAs).
const UA_RETRY_STATUSES = new Set([400, 403, 418, 429]);
// Sites (and their subdomains) that block every automated check, so checking them only adds noise.
// Their links are counted in one line instead of listed. DOI links (doi.org, dl.acm.org/doi/...,
// link.springer.com), npm package links (npmjs.com/package/...), and Wayback Machine links
// (web.archive.org/web/...) are not here: they are checked through their official APIs instead.
const BLOCKING_HOSTS = ['linkedin.com', 'twitter.com', 'x.com', 'iso.org', 'slack.com'];
// Where links are written: content pages, and layouts/data/config for links on every page
const SOURCE_DIRS = ['content', 'layouts', 'data'].map(d => path.join(SITE_DIR, d));
const SOURCE_FILES = [path.join(SITE_DIR, 'hugo.yaml'), path.join(SITE_DIR, 'firebase.json')];

const redirects = JSON.parse(fs.readFileSync(path.join(SITE_DIR, 'firebase.json'), 'utf8')).hosting.redirects;
const exactRedirects = new Map(
  redirects.filter(r => r.source).map(r => [r.source.replace(/\/$/, '').toLowerCase(), r.destination])
);
const regexRedirects = redirects.filter(r => r.regex).map(r => [new RegExp(r.regex), r.destination]);

function resolveRedirect(urlPath) {
  const exact = exactRedirects.get(urlPath.replace(/\/$/, '').toLowerCase());
  if (exact) return exact;
  for (const [regex, destination] of regexRedirects) {
    const match = urlPath.match(regex);
    if (match) return destination.replace(/:(\d)/g, (_, n) => match[Number(n)]);
  }
  return null;
}

function findFile(urlPath) {
  const rel = decodeURIComponent(urlPath).replace(/^\//, '');
  for (const candidate of [rel, path.join(rel, 'index.html')]) {
    const full = path.join(PUBLIC_DIR, candidate);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
  }
  return null;
}

const idCache = new Map();
function pageIds(file) {
  if (!idCache.has(file)) {
    const html = fs.readFileSync(file, 'utf8');
    const ids = new Set();
    for (const m of html.matchAll(/\bid=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) ids.add(decodeEntities(m[1] ?? m[2] ?? m[3]));
    idCache.set(file, ids);
  }
  return idCache.get(file);
}

function decodeEntities(s) {
  return s.replace(/&amp;/g, '&').replace(/&#43;/g, '+').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function listPages(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listPages(full);
    return entry.name.endsWith('.html') ? [full] : [];
  });
}

const problems = [];
const external = new Map();

function checkInternal(url, page, viaGo = null, hops = 0) {
  if (SKIP_PATHS.some(p => url.pathname.startsWith(p))) return;
  const shown = viaGo ? `${viaGo} -> ${url.pathname}${url.hash}` : `${url.pathname}${url.hash}`;
  if (url.pathname.startsWith('/go/') || url.pathname.startsWith('/goto/')) {
    const destination = resolveRedirect(url.pathname);
    if (!destination) return problems.push({ page, link: shown, needle: viaGo || url.pathname + url.hash, problem: 'no /go/ redirect' });
    if (hops > 3) return problems.push({ page, link: shown, needle: viaGo || url.pathname + url.hash, problem: 'redirect loop' });
    const target = new URL(destination, ORIGIN);
    if (!OWN_HOSTS.has(target.hostname)) return addExternal(target.href, page);
    return checkInternal(target, page, viaGo || url.pathname, hops + 1);
  }
  const file = findFile(url.pathname);
  if (!file) return problems.push({ page, link: shown, needle: viaGo || url.pathname + url.hash, problem: 'page does not exist' });
  const anchor = decodeURIComponent(url.hash.slice(1));
  if (anchor && file.endsWith('.html') && !pageIds(file).has(anchor)) {
    problems.push({ page, link: shown, needle: viaGo || url.pathname + url.hash, problem: 'anchor does not exist' });
  }
}

function addExternal(href, page) {
  const url = href.split('#')[0];
  if (!external.has(url)) external.set(url, new Set());
  external.get(url).add(page);
}

for (const file of listPages(PUBLIC_DIR)) {
  const page = '/' + path.relative(PUBLIC_DIR, file).split(path.sep).join('/').replace(/index\.html$/, '');
  if (SKIP_PAGES.some(p => page.startsWith(p))) continue;
  const html = fs.readFileSync(file, 'utf8').replace(/<script\b[\s\S]*?<\/script>/g, '');
  for (const m of html.matchAll(/\b(?:href|src)=(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    const raw = decodeEntities((m[1] ?? m[2] ?? m[3]).trim());
    if (!raw || /^(mailto|javascript|data|tel):/i.test(raw)) continue;
    let url;
    try { url = new URL(raw, ORIGIN + page); } catch { problems.push({ page, link: raw, needle: raw, problem: 'invalid URL' }); continue; }
    if (OWN_HOSTS.has(url.hostname)) {
      if (raw.startsWith('#')) {
        const anchor = decodeURIComponent(url.hash.slice(1));
        if (anchor && !pageIds(file).has(anchor)) problems.push({ page, link: raw, needle: raw, problem: 'anchor does not exist' });
      } else {
        checkInternal(url, page);
      }
    } else if (/^https?:$/.test(url.protocol)) {
      addExternal(url.href, page);
    }
  }
}

// Every /go/ rule is shared outside the site too, so check rules that no page links to as well
for (const r of redirects.filter(r => r.source && !/[:*]/.test(r.source))) {
  const target = new URL(r.destination, ORIGIN);
  if (OWN_HOSTS.has(target.hostname)) checkInternal(target, 'firebase.json', r.source);
}

const hostIn = (url, hosts) => {
  const host = new URL(url).hostname;
  return hosts.some(h => host === h || host.endsWith('.' + h));
};

// doi.org/10.x/y, dl.acm.org/doi/(abs/|pdf/|full/)10.x/y, and link.springer.com/.../10.x/y -> 10.x/y
function doiOf(url) {
  const u = new URL(url);
  if (u.hostname === 'doi.org' || u.hostname === 'dx.doi.org') return decodeURIComponent(u.pathname.slice(1)) || null;
  const acm = u.hostname === 'dl.acm.org' && u.pathname.match(/^\/doi\/(?:abs\/|pdf\/|full\/|epdf\/)?(10\.[^?#]+)/);
  if (acm) return decodeURIComponent(acm[1]);
  if (u.hostname === 'link.springer.com') {
    const springer = u.pathname.match(/^\/(?:article|chapter|book|referenceworkentry|protocol)\/(10\.[^?#]+?)\/?$/)
      || u.pathname.match(/^\/content\/pdf\/(10\.[^?#]+?)(?:\.pdf)?\/?$/);
    if (springer) return decodeURIComponent(springer[1]);
  }
  return null;
}

// Publishers block automated requests, but doi.org has an API that says whether a DOI exists
async function checkDoi(doi) {
  const res = await fetch(`https://doi.org/api/handles/${encodeURI(doi)}`, { signal: AbortSignal.timeout(20000) });
  if (res.status === 404) return { ok: false, status: 'DOI not found' };
  if (!res.ok) return { ok: null, status: res.status };
  const body = await res.json();
  return body.responseCode === 1 ? { ok: true } : { ok: false, status: `DOI not found (${body.responseCode})` };
}

// web.archive.org/web/<timestamp>/<original url> -> { timestamp, original }
function waybackOf(url) {
  const m = url.match(/^https?:\/\/web\.archive\.org\/web\/(\d{4,14})[a-z_]*\/(.+)$/);
  return m ? { timestamp: m[1], original: m[2] } : null;
}

// web.archive.org answers 429 to every request from Node's fetch, but archive.org has an API
// that says whether a snapshot exists. A missing snapshot is reported as not verified, not as
// broken, because the API can miss snapshots that exist.
async function checkWayback({ timestamp, original }) {
  const api = `https://archive.org/wayback/available?url=${encodeURIComponent(original)}`;
  // The API reports its own lookup failures (usually a timeout) in the body, with status 200.
  // Lookups that time out with the timestamp often work without it, so that is the second try.
  let error;
  for (const query of [`&timestamp=${timestamp}`, '']) {
    const res = await fetch(api + query, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) return { ok: null, status: res.status };
    const body = await res.json();
    if (body.archived_snapshots?.closest?.available) return { ok: true };
    if (!body.error) return { ok: null, status: 'no archived snapshot found' };
    error = body.error;
  }
  return { ok: null, status: `archive.org API ${error.code || 'error'}` };
}

// npmjs.com/package/<name> or /package/@<scope>/<name>(/v/<version>) -> { name, version }
function npmOf(url) {
  const u = new URL(url);
  if (u.hostname !== 'www.npmjs.com' && u.hostname !== 'npmjs.com') return null;
  const m = u.pathname.match(/^\/package\/((?:@[^/]+\/)?[^/]+?)(?:\/v\/([^/]+))?\/?$/);
  return m ? { name: decodeURIComponent(m[1]), version: m[2] ? decodeURIComponent(m[2]) : null } : null;
}

// npmjs.com answers automated web requests with 403 Cloudflare challenges, but the npm registry API
// reports whether a package (or package version) exists.
async function checkNpm({ name, version }) {
  const pkgPath = version ? `${encodeURIComponent(name)}/${encodeURIComponent(version)}` : encodeURIComponent(name);
  const res = await fetch(`https://registry.npmjs.org/${pkgPath}`, {
    headers: { Accept: 'application/vnd.npm.install-v1+json, application/json' },
    signal: AbortSignal.timeout(20000),
  });
  res.body?.cancel();
  if (res.status === 404) return { ok: false, status: 'npm package not found' };
  return res.ok ? { ok: true } : { ok: null, status: res.status };
}

async function checkExternal() {
  const results = { broken: [], unverified: [], blocking: [] };
  const urls = [...external.keys()].filter(u => !SKIP_EXTERNAL_HOSTS.has(new URL(u).hostname));
  results.blocking = urls.filter(u => hostIn(u, BLOCKING_HOSTS));
  const botHeaders = {
    'User-Agent': 'owasp-ai-exchange-link-checker/1.0 (+https://github.com/OWASP/www-project-ai-security-and-privacy-guide)',
    Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
  };
  const browserHeaders = {
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
  };
  async function check(url) {
    const doi = doiOf(url);
    const wayback = waybackOf(url);
    const npm = npmOf(url);
    const apiCheck = doi ? () => checkDoi(doi) : wayback ? () => checkWayback(wayback) : npm ? () => checkNpm(npm) : null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (apiCheck) {
          const r = await apiCheck();
          if (r.ok) return;
          if (r.ok === null && attempt === 0) continue;
          return (r.ok === false ? results.broken : results.unverified).push({ url, status: r.status });
        }
        const headers = attempt === 0 ? botHeaders : browserHeaders;
        const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(20000) });
        res.body?.cancel();
        if (res.ok) return;
        if (attempt === 0 && (UA_RETRY_STATUSES.has(res.status) || res.status >= 500)) {
          if (res.status === 429 || res.status >= 500) await new Promise(r => setTimeout(r, 3000));
          continue;
        }
        const bucket = GONE_STATUSES.has(res.status) ? results.broken : results.unverified;
        return bucket.push({ url, status: res.status });
      } catch (err) {
        if (attempt === 0) continue;
        // fetch reports most failures as a bare TypeError; the cause says what went wrong
        const code = err.cause?.code || err.cause?.message || err.name;
        // A missing domain is a dead link; timeouts and resets may be temporary
        const bucket = code === 'ENOTFOUND' ? results.broken : results.unverified;
        return bucket.push({ url, status: code });
      }
    }
  }
  const queue = urls.filter(u => !hostIn(u, BLOCKING_HOSTS));
  await Promise.all(Array.from({ length: 8 }, async () => { while (queue.length) await check(queue.shift()); }));
  console.log(`External: checked ${urls.length} URLs`);
  return results;
}

// --- Report, grouped by the file to edit ---

const REPO_DIR = path.join(__dirname, '..');
let sourceIndex = null;
function sources() {
  if (!sourceIndex) {
    const listAll = dir => fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const full = path.join(dir, e.name);
      return e.isDirectory() ? listAll(full) : [full];
    }) : [];
    const files = [...SOURCE_DIRS.flatMap(listAll), ...SOURCE_FILES.filter(f => fs.existsSync(f))]
      .filter(f => /\.(md|html|ya?ml|json|toml|csv)$/.test(f) && !f.endsWith('.orig'));
    sourceIndex = files.map(f => ({ file: path.relative(REPO_DIR, f).split(path.sep).join('/'), text: fs.readFileSync(f, 'utf8') }));
  }
  return sourceIndex;
}

// The files that contain a link as written. The content file of the page it is on comes first:
// a link like "#anchor" or "/docs/" is written in many files.
function sourceFilesFor(needle, pages) {
  const variants = [...new Set([needle, needle.replace(/\/$/, ''), needle.replace(/&/g, '&amp;')])].filter(v => v.length > 1);
  const found = sources().filter(s => variants.some(v => s.text.includes(v))).map(s => s.file);
  const pageFiles = pages.flatMap(p => {
    const rel = p.replace(/^\/|\/$/g, '');
    return ['.md', '/_index.md', '/index.md'].map(ext => `content/ai_exchange/content/${rel || '_index'}${rel ? ext : '.md'}`);
  });
  const own = found.filter(f => pageFiles.includes(f));
  if (own.length) return own;
  if (found.length) return found;
  return [`(source not found, on ${pages.join(', ')})`];
}

function report({ internal, broken = [], unverified = [], blocking = [] }) {
  const byFile = new Map();
  const add = (files, row) => files.forEach(f => {
    if (!byFile.has(f)) byFile.set(f, []);
    byFile.get(f).push(row);
  });
  const pagesOf = url => [...external.get(url)];
  for (const p of internal) add(sourceFilesFor(p.needle, [p.page]), { order: 0, text: `BROKEN        ${p.problem}: ${p.link}` });
  for (const r of broken) add(sourceFilesFor(r.url, pagesOf(r.url)), { order: 0, text: `BROKEN        ${r.status}: ${r.url}` });
  for (const r of unverified) add(sourceFilesFor(r.url, pagesOf(r.url)), { order: 1, text: `NOT VERIFIED  ${r.status}: ${r.url}` });

  // Files with broken links first, then files with only unverified links
  const files = [...byFile.entries()].sort(([a, ra], [b, rb]) =>
    Math.min(...ra.map(r => r.order)) - Math.min(...rb.map(r => r.order)) || a.localeCompare(b));
  const lines = [];
  for (const [file, rows] of files) {
    lines.push('', file, ...rows.sort((a, b) => a.order - b.order).map(r => `  ${r.text}`));
  }
  if (blocking.length) {
    const hosts = [...new Set(blocking.map(u => new URL(u).hostname.replace(/^www\./, '')))].sort();
    lines.push('', `Not checked: ${blocking.length} link(s) to sites that block every automated check (${hosts.join(', ')})`);
  }
  lines.push('', `Broken: ${internal.length + broken.length}, not verified: ${unverified.length}`);
  if (unverified.length) lines.push('NOT VERIFIED: the site blocked the check, had a server error or timed out, so the link may be fine. Check it in a browser.');
  const text = lines.join('\n');
  console.log(text);
  return text + '\n';
}

(async () => {
  console.log(`Internal: ${problems.length} problem(s)`);
  let failed = problems.length > 0;
  let results = {};
  if (process.argv.includes('--external')) {
    results = await checkExternal();
    failed = failed || results.broken.length > 0;
  }
  const summary = report({ internal: problems, ...results });
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Link check\n```\n' + summary + '```\n');
  }
  process.exit(failed ? 1 : 0);
})();
