// Web Tools API — endpoint implementations.
// extract (regex HTML → markdown/text, SSRF-guarded), geocode/reverse (Nominatim),
// urlcheck (URLhaus lookup + heuristics). No heavy dependencies.

export const UA =
  'web-tools-api/1.0 (x402 paid API; operator contact: Imayaizanayafi@gmail.com)';

// ---------------------------------------------------------------- SSRF guard

const PRIVATE_HOST_RE = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^0\.0\.0\.0$/,
  /^\[?::1\]?$/,
  /^\[?::$/,
  /^\[?f[cd]/i, // fc00::/7, fdxx unique-local
  /^\[?fe[89ab]/i, // fe80::/10 link-local
];

/** IPv4/IPv6 literals that are private/reserved, and short-hostname forms. */
function isPrivateIpLiteral(host) {
  const h = host.replace(/^\[|\]$/g, '');
  if (h.includes(':')) return true; // IPv6 literal: allow only public via regex above; block all literal v6 (conservative SSRF guard)
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some((n) => Number.isNaN(n) || n > 255)) return true;
  const [a, b] = o;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a >= 224)
  );
}

/**
 * Validate an http(s) URL and reject private/localhost targets (SSRF guard).
 * @returns {{ok: true, url: URL} | {ok: false, error: string, message: string}}
 */
export function guardUrl(raw, { allowPrivate = false } = {}) {
  if (!raw || typeof raw !== 'string') {
    return { ok: false, error: 'invalid_url', message: 'Provide a ?url=… http(s) URL' };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: 'invalid_url', message: `Not a valid URL: ${raw.slice(0, 200)}` };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'invalid_url', message: `Only http(s) allowed, got ${url.protocol}` };
  }
  if (!url.hostname) {
    return { ok: false, error: 'invalid_url', message: 'URL has no hostname' };
  }
  if (!allowPrivate) {
    const host = url.hostname;
    if (PRIVATE_HOST_RE.some((re) => re.test(host)) || isPrivateIpLiteral(host)) {
      return { ok: false, error: 'blocked_target', message: `Refusing to fetch private/localhost target: ${host}` };
    }
    if (host.endsWith('.') && host === '.') {
      return { ok: false, error: 'invalid_url', message: 'URL has no hostname' };
    }
  }
  return { ok: true, url };
}

// ------------------------------------------------------------ HTML → extract

const STRIP_BLOCK_RE = /<(script|style|noscript|template|svg|iframe|form)\b[^>]*>[\s\S]*?<\/\1>/gi;
const SELF_STRIP_RE = /<(?:script|style|noscript|template|svg|iframe|form|br|hr|input|img|meta|link|!doctype)\b[^>]*\/?>/gi;
const COMMENT_RE = /<!--[\s\S]*?-->/g;

const DROP_TAGS = new Set(['nav', 'header', 'footer', 'aside', 'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'form', 'button', 'select', 'label']);

/** Decode common HTML entities and strip remaining tags → plain text. */
function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

function tagOf(tag) {
  return (tag.match(/^<\s*([a-zA-Z0-9]+)/) || [])[1]?.toLowerCase() ?? '';
}

/**
 * Lightweight regex/token HTML parser → { title, markdown, text, metadata }.
 * Heuristics: drop nav/header/footer/aside/script/style and container blocks
 * with very high link density (ad menus); headings/lists/links become markdown.
 */
export function extractFromHtml(html, baseUrl) {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  const meta = {};
  const metaRe = /<meta\s+[^>]*>/gi;
  for (const m of html.match(metaRe) || []) {
    const name = (m.match(/(?:name|property)\s*=\s*["']([^"']+)["']/i) || [])[1]?.toLowerCase();
    const content = (m.match(/content\s*=\s*["']([^"']*)["']/i) || [])[1];
    if (name && content) meta[name] = decodeEntities(content);
  }

  let body = html;
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i);
  if (bodyMatch) body = bodyMatch[1];
  body = body.replace(COMMENT_RE, '').replace(STRIP_BLOCK_RE, '');

  // Tokenize into a flat list of open/close/text events.
  const tokens = [];
  const re = /<\s*(\/)?\s*([a-zA-Z0-9!]+)([^>]*)>|([^<]+)/g;
  let m;
  while ((m = re.exec(body))) {
    if (m[2]) {
      const tag = m[2].toLowerCase();
      if (tag === 'doctype' || tag === '!doctype') continue;
      tokens.push({ type: m[1] ? 'close' : 'open', tag, attrs: m[3] || '' });
    } else if (m[4]) {
      const text = decodeEntities(m[4].replace(/\s+/g, ' ')).trim();
      if (text) tokens.push({ type: 'text', text });
    }
  }

  // Link-density per block: walk with an open-element stack, emit markdown.
  const out = [];
  const openSelfClose = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source']);
  const stack = [];
  let buf = '';
  let linkCount = 0;
  let wordCount = 0;
  let currentLinkHref = null;
  let currentTag = null; // heading/list context

  const flushBlock = () => {
    const t = buf.replace(/\s+/g, ' ').trim();
    buf = '';
    const links = linkCount;
    linkCount = 0; // link density is per-block
    if (!t) return;
    const words = t.split(/\s+/).length;
    const density = links && words ? links / Math.max(words, links) : 0;
    if (stack.some((s) => DROP_TAGS.has(s))) return;
    if (words >= 1 && links > 0 && words <= links * 2 && density > 0.4) return; // nav/ads heuristic
    out.push({ tag: currentTag, text: t, href: null });
  };

  for (const tok of tokens) {
    if (tok.type === 'open') {
      if (openSelfClose.has(tok.tag)) continue;
      if (tok.tag === 'a') {
        const href = (tok.attrs.match(/href\s*=\s*["']([^"']*)["']/i) || [])[1];
        if (currentLinkHref === null) {
          currentLinkHref = href;
          buf += '[';
        }
        linkCount += 1;
        continue;
      }
      stack.push(tok.tag);
      const blockLevel = /^(p|h[1-6]|li|blockquote|pre|div|section|article|td|th|tr|ul|ol|table|main|figure)$/.test(tok.tag);
      if (blockLevel) flushBlock();
      if (/^h[1-6]$/.test(tok.tag)) currentTag = tok.tag;
      if (tok.tag === 'li') { currentTag = 'li'; buf += '- '; }
    } else if (tok.type === 'close') {
      if (openSelfClose.has(tok.tag)) continue;
      if (tok.tag === 'a') {
        if (currentLinkHref !== null) {
          buf += `](${currentLinkHref})`;
          currentLinkHref = null;
        }
        continue;
      }
      while (stack.length && stack[stack.length - 1] !== tok.tag) stack.pop();
      stack.pop();
      if (tok.tag === currentTag) {
        flushBlock();
        currentTag = null;
      } else if (/^(p|div|section|article|tr|table|ul|ol|blockquote|pre|main|figure|td|th)$/.test(tok.tag)) {
        flushBlock();
      }
    } else {
      wordCount += tok.text.split(/\s+/).length;
      buf += tok.text + ' ';
    }
  }
  flushBlock();

  // Render markdown: headings with #, list items as-is, paragraphs plain.
  const mdParts = [];
  let lastWasList = false;
  for (const b of out) {
    if (b.tag === 'li') {
      if (!lastWasList) mdParts.push('');
      mdParts.push(b.text.startsWith('- ') ? b.text : `- ${b.text}`);
      lastWasList = true;
    } else {
      const level = b.tag ? Number(b.tag[1]) : 0;
      if (!lastWasList) mdParts.push('');
      mdParts.push(level >= 1 && level <= 6 ? `${'#'.repeat(level)} ${b.text}` : b.text);
      lastWasList = false;
    }
  }
  let markdown = mdParts.join('\n').replace(/\n{3,}/g, '\n\n').trim()
    .replace(/\[\s*([^[\]]*?)\s*\]\(/g, '[$1](')          // trim inside link text
    .replace(/\]\(([^)]+)\)(?=[A-Za-z(])/g, ']($1) ');     // restore space after links
  let text = out.map((b) => b.text).join('\n').replace(/\n{3,}/g, '\n\n');
  if (text.length > 50000) text = `${text.slice(0, 50000)}… [truncated]`;
  if (markdown.length > 50000) markdown = `${markdown.slice(0, 50000)}… [truncated]`;

  const metadata = {};
  for (const k of ['description', 'og:title', 'og:description', 'og:site_name', 'og:image', 'author', 'article:published_time', 'generator']) {
    if (meta[k]) metadata[k] = meta[k];
  }
  if (meta['og:url']) metadata.url = meta['og:url'];

  return {
    title: title ? decodeEntities(title.replace(/\s+/g, ' ').trim()) : metadata['og:title'] ?? null,
    markdown,
    text,
    metadata,
    wordCount,
    blocks: out.length,
  };
}

/** Fetch a URL (15 s timeout) and extract the main content. */
export async function extractUrl(rawUrl, fetchImpl = fetch) {
  const g = guardUrl(rawUrl);
  if (!g.ok) throw Object.assign(new Error(g.message), { code: g.error, status: 400 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let res;
  try {
    res = await fetchImpl(g.url.toString(), {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
    });
  } catch (e) {
    clearTimeout(timer);
    const msg = e.name === 'AbortError' ? 'upstream fetch timed out (15s)' : `upstream fetch failed: ${e.message}`;
    throw Object.assign(new Error(msg), { code: 'upstream_unavailable', status: 502 });
  }
  clearTimeout(timer);
  if (!res.ok) {
    throw Object.assign(new Error(`upstream responded ${res.status}`), { code: 'upstream_error', status: 502 });
  }
  const ct = res.headers.get('content-type') ?? '';
  // Re-validate the FINAL redirect target (public page can 30x to private host).
  const finalGuard = guardUrl(res.url || g.url.toString());
  if (!finalGuard.ok) throw Object.assign(new Error(finalGuard.message), { code: finalGuard.error, status: 400 });
  // Stream-read with a byte cap so a huge response can't blow the isolate.
  const MAX_BYTES = 2_000_000; // 2 MB raw cap before truncation to 50k chars
  let html, received;
  if (!res.body) {
    html = await res.text();
  } else {
    const reader = res.body.getReader();
    html = '';
    received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      html += new TextDecoder('utf-8', { fatal: false }).decode(value, { stream: true });
      if (received >= MAX_BYTES) { await reader.cancel(); break; }
    }
  }
  const extracted = ct && !ct.includes('html') && !ct.includes('xml')
    ? { title: null, markdown: html.slice(0, 50000), text: html.slice(0, 50000), metadata: { contentType: ct }, wordCount: html.split(/\s+/).length, blocks: 1 }
    : extractFromHtml(html, g.url.toString());
  return {
    url: res.url || g.url.toString(),
    finalUrl: res.url || g.url.toString(),
    contentType: ct || 'unknown',
    status: res.status,
    title: extracted.title,
    markdown: extracted.markdown,
    text: extracted.text,
    metadata: extracted.metadata,
    wordCount: extracted.wordCount,
    truncated: extracted.text.length >= 50000,
  };
}

// ------------------------------------------------------------------ Nominatim

const NOMINATIM_BASE = 'https://nominatim.openstreetmap.org';

async function fetchBoundedJson(url, opts, label, fetchImpl = fetch, requireJson = true) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let res;
  try {
    res = await fetchImpl(url, { ...opts, signal: controller.signal });
  } catch (e) {
    const msg = e.name === 'AbortError' ? `${label} fetch timed out (15s)` : `${label} fetch failed: ${e.message}`;
    throw Object.assign(new Error(msg), { code: 'upstream_unavailable', status: 502 });
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw Object.assign(new Error(`${label} responded ${res.status}`), { code: 'upstream_error', status: 502 });
  }
  const ct = res.headers.get('content-type') ?? '';
  if (requireJson && !ct.includes('json')) {
    throw Object.assign(new Error(`${label} returned non-JSON`), { code: 'upstream_error', status: 502 });
  }
  return res.json();
}

async function nominatim(path, params, fetchImpl) {
  const u = new URL(`${NOMINATIM_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
  u.searchParams.set('format', 'jsonv2');
  return fetchBoundedJson(u.toString(), {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  }, 'nominatim', fetchImpl);
}

function parsePlace(row) {
  return {
    lat: Number(row.lat),
    lon: Number(row.lon),
    display_name: row.display_name ?? null,
    type: row.type ?? row.category ?? null,
    category: row.category ?? row.class ?? null,
    importance: row.importance ?? null,
    placeId: row.place_id ?? null,
  };
}

/** geocode: free-text query → up to 5 candidate coordinates. */
export async function geocode(q, fetchImpl = fetch) {
  const rows = await nominatim('/search', { q, limit: 5 }, fetchImpl);
  if (!Array.isArray(rows)) {
    throw Object.assign(new Error('nominatim returned unexpected payload'), { code: 'upstream_error', status: 502 });
  }
  return {
    query: q,
    source: 'nominatim.openstreetmap.org (ODbL)',
    count: rows.length,
    results: rows.map(parsePlace),
  };
}

const NUM = /^-?\d{1,3}(\.\d+)?$/;
const inRange = (v, lim) => Number(v) >= -lim && Number(v) <= lim;

/** Validate geocode / reverse params. Present-but-invalid → 400. */
export function validateGeoParams({ q, lat, lon }) {
  if (q !== undefined && q !== null) {
    const s = String(q).trim();
    if (!s) return { error: 'invalid_q', message: '?q= must be a non-empty place/address string' };
    if (s.length > 200) return { error: 'invalid_q', message: '?q= too long (max 200 chars)' };
    return { ok: true, q: s };
  }
  if (lat !== undefined || lon !== undefined) {
    if (!NUM.test(String(lat ?? '')) || !inRange(lat, 90)) {
      return { error: 'invalid_lat', message: '?lat= must be a number in [-90, 90]' };
    }
    if (!NUM.test(String(lon ?? '')) || !inRange(lon, 180)) {
      return { error: 'invalid_lon', message: '?lon= must be a number in [-180, 180]' };
    }
    return { ok: true, lat: String(lat), lon: String(lon) };
  }
  return { ok: true }; // bare probe — still goes through the 402 gate
}

/** reverse: coordinates → address. */
export async function reverseGeocode(lat, lon, fetchImpl = fetch) {
  const row = await nominatim('/reverse', { lat, lon, zoom: 18 }, fetchImpl);
  if (!row || typeof row !== 'object' || row.error) {
    return { lat: Number(lat), lon: Number(lon), source: 'nominatim.openstreetmap.org (ODbL)', found: false, display_name: null, type: null };
  }
  const p = { ...parsePlace(row), found: true };
  return { ...p, lat: Number(lat), lon: Number(lon), source: 'nominatim.openstreetmap.org (ODbL)' };
}

// ------------------------------------------------------------------- urlcheck

const PHISHING_BLOCKLIST = new Set([
  'paypa1.com', 'paypai-secure.com', 'amaz0n-verify.com', 'appleid-verify.com',
  'secure-login-netflix.com', 'netflix-billing-update.com', 'facebook-security-alert.com',
  'coinbase-wallet-restore.com', 'metamask-login.io', 'binance-secure-verify.com',
  'google-drive-login-support.com', 'microsoft-verifyaccount.com', 'whatsapp-web-security.com',
  'update-your-password.com', 'account-verification-required.com',
]);

const RISKY_TLDS = new Set(['zip', 'mov', 'tk', 'top', 'xyz', 'click', 'work', 'country', 'gq', 'ml', 'cf', 'loan', 'men', 'mom', 'rest', 'cam', 'quest']);
const URLHAUS_API = 'https://urlhaus-api.abuse.ch/v1/url/';

function isIpLiteralHost(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function heuristicVerdict(u) {
  const reasons = [];
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (PHISHING_BLOCKLIST.has(host)) reasons.push(`hostname on hardcoded phishing blocklist: ${host}`);
  if (isIpLiteralHost(host)) reasons.push('raw IP address used as hostname (common in malware distribution)');
  if (u.username || u.password) reasons.push('userinfo (\'@\') embedded in URL (classic phishing obfuscation)');
  if (/xn--/i.test(host)) reasons.push('punycode hostname (possible homograph/idn spoofing)');
  const tld = host.split('.').pop();
  if (RISKY_TLDS.has(tld)) reasons.push(`risky TLD .${tld}`);
  if (u.protocol === 'http:' && !isIpLiteralHost(host)) reasons.push('plain http (no TLS)');
  if (/(login|verify|secure|update|account|billing|confirm|wallet)/i.test(host) && u.protocol === 'http:') {
    reasons.push('credential-flavored keyword over plain http');
  }
  if (reasons.some((r) => r.includes('blocklist'))) return { verdict: 'DANGEROUS', reasons };
  if (reasons.length >= 2) return { verdict: 'SUSPICIOUS', reasons };
  if (reasons.length === 1) {
    // single weak signal (http-only) is still SAFE-ish; anything else suspicious
    return reasons[0].startsWith('plain http')
      ? { verdict: 'SAFE', reasons }
      : { verdict: 'SUSPICIOUS', reasons };
  }
  return { verdict: 'SAFE', reasons: ['no heuristic signals triggered'] };
}

/**
 * urlcheck: URLhaus database lookup (POST /v1/url/, public, no key) with
 * heuristic fallback. Verdicts are heuristics, NOT full threat intel.
 */
export async function urlCheck(rawUrl, fetchImpl = fetch) {
  const g = guardUrl(rawUrl);
  if (!g.ok) throw Object.assign(new Error(g.message), { code: g.error, status: 400 });
  const u = g.url;
  const host = u.hostname.toLowerCase();

  // 1) URLhaus exact-URL lookup (public endpoint, no API key required).
  let urlhaus = null;
  try {
    const body = new URLSearchParams({ url: u.toString() });
    const data = await fetchBoundedJson(URLHAUS_API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
      body: body.toString(),
    }, 'urlhaus', fetchImpl, false);
    if (data && data.query_status === 'ok') {
      urlhaus = {
        listed: true,
        threat: data.threat ?? null,
        firstSeen: data.first_seen ?? null,
        lastSeen: data.last_seen ?? null,
      };
    } else if (data && data.query_status === 'no_results') {
      urlhaus = { listed: false };
    } else {
      urlhaus = { listed: null, note: `urlhaus query_status=${data?.query_status ?? 'unknown'}` };
    }
  } catch (e) {
    urlhaus = { listed: null, note: `urlhaus unreachable: ${e.message}` };
  }

  const h = heuristicVerdict(u);
  let verdict = h.verdict;
  const reasons = [...h.reasons];
  if (urlhaus?.listed === true) {
    verdict = 'DANGEROUS';
    reasons.unshift(`URL listed on URLhaus malware database (threat: ${urlhaus.threat ?? 'malware'})`);
  }
  const riskScore = verdict === 'DANGEROUS' ? 100 : verdict === 'SUSPICIOUS' ? 50 : 0;
  return {
    url: u.toString(),
    host,
    verdict,
    riskScore,
    reasons,
    urlhaus,
    method: 'urlhaus db lookup + heuristics (NOT full threat intel — see README)',
  };
}

/** Validate extract / urlcheck param for the pre-gate middleware. */
export function validateUrlParam(url) {
  if (url === undefined) return { ok: true }; // bare probe → 402 gate
  return guardUrl(url); // present-but-invalid (bad scheme, private IP, localhost) → 400 pre-gate
}
