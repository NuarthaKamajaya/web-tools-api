// Worker tests — vitest. Exercises the Hono app via app.request() with an
// in-memory stub facilitator (no network) and a fully mocked fetchImpl serving
// fixtures for target pages, Nominatim and URLhaus.
import { describe, it, expect } from 'vitest';
import { createWorkerApp, workerConfig } from '../src/worker.mjs';
import {
  guardUrl, extractFromHtml, validateGeoParams, validateUrlParam,
} from '../src/tools.mjs';

const SELLER = '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PRICE = '$0.003';
const AMOUNT = '3000';

function stubFacilitator() {
  return {
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }],
      extensions: [],
    }),
    verify: async () => ({ isValid: true, payer: '0x1234567890abcdef1234567890abcdef12345678' }),
    settle: async () => ({ success: true, transaction: '0xdeadbeef', network: 'eip155:8453' }),
  };
}

// ------------------------------------------------------------------ fixtures
const FIXTURES = {
  page: `<!doctype html><html><head><title>Example News</title>
<meta name="description" content="Daily example news digest">
<meta property="og:title" content="Example News OG"></head><body>
<nav><a href="/home">Home</a><a href="/sports">Sports</a><a href="/tech">Tech</a></nav>
<script>var tracker = 'nope';</script>
<header><h1>Example News</h1></header>
<article><h2>Markets rally on quiet day</h2>
<p>Stocks climbed modestly today as traders digested the latest inflation report.
Analysts said the move was expected and mostly technical in nature.</p>
<p>Read the <a href="https://example.com/full">full report</a> for details on
sector performance and outlook.</p>
<ul><li>Sector A gained 1.2 percent</li><li>Sector B lost 0.4 percent</li></ul>
</article>
<footer><a href="/about">About</a><a href="/privacy">Privacy</a><a href="/ads">Ads</a><a href="/terms">Terms</a></footer>
</body></html>`,
  nominatimSearch: [
    {
      place_id: 123, lat: '-6.175392', lon: '106.827153',
      display_name: 'Monumen Nasional, Jakarta Pusat, DKI Jakarta, Indonesia',
      type: 'monument', category: 'tourism', importance: 0.72,
    },
    {
      place_id: 456, lat: '-6.914444', lon: '107.609444',
      display_name: 'Monas, Bandung, Jawa Barat, Indonesia',
      type: 'yes', category: 'building', importance: 0.41,
    },
  ],
  nominatimReverse: {
    place_id: 789, lat: '-6.2', lon: '106.816666',
    display_name: 'Jalan Medan Merdeka Selatan, Gambir, Jakarta Pusat, DKI Jakarta, 10110, Indonesia',
    type: 'primary', category: 'highway', importance: 0.6,
  },
};

function mockFetch(overrides = {}) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    const ov = Object.entries(overrides).find(([k]) => url.includes(k));
    if (ov) {
      if (ov[1] === 'throw') throw new Error('network unreachable');
      if (ov[1] === 'http503') return { ok: false, status: 503, headers: new Headers(), text: async () => 'unavailable' };
    }
    if (url.includes('nominatim.openstreetmap.org/search')) {
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(FIXTURES.nominatimSearch), json: async () => FIXTURES.nominatimSearch };
    }
    if (url.includes('nominatim.openstreetmap.org/reverse')) {
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(FIXTURES.nominatimReverse), json: async () => FIXTURES.nominatimReverse };
    }
    if (url.includes('urlhaus-api.abuse.ch')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => '{}', json: async () => ({ query_status: 'no_results' }) };
    }
    if (url.startsWith('http://') || url.startsWith('https://')) {
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }), text: async () => FIXTURES.page };
    }
    return { ok: false, status: 404, headers: new Headers(), text: async () => '{}' };
  };
  fn.calls = calls;
  return fn;
}

function makeApp(overrides = {}, extraDeps = {}) {
  return createWorkerApp(overrides, {
    fetchImpl: mockFetch(),
    facilitator: stubFacilitator(),
    bypassHeader: 'x-test-bypass',
    bypassValue: 'letmein',
    ...extraDeps,
  });
}

const bypass = { 'x-test-bypass': 'letmein' };

// Decode the base64url PAYMENT-REQUIRED header per x402 v2.
function decodePaymentHeader(res) {
  const hdr = res.headers.get('payment-required');
  expect(hdr).toBeTruthy();
  const b64 = hdr.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
}

describe('free routes', () => {
  it('GET /health → 200 with the four paid endpoints and $0.003 price', async () => {
    const res = await makeApp().request('/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.paidEndpoints).toEqual(['/v1/extract', '/v1/geocode', '/v1/reverse', '/v1/urlcheck']);
    expect(body.price).toBe(PRICE);
    expect(body.network).toBe('eip155:8453');
  });

  it('GET /openapi.json → all 4 paid paths with x-payment-info (payTo + price)', async () => {
    const res = await makeApp().request('/openapi.json');
    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc.openapi).toMatch(/^3\./);
    for (const p of PAID_PATHS_ARRAY()) {
      expect(doc.paths[p]).toBeTruthy();
      expect(doc.paths[p].get['x-payment-info']).toMatchObject({
        protocol: 'x402', network: 'eip155:8453', payTo: SELLER, price: PRICE,
      });
    }
  });

  it('GET /.well-known/x402 → manifest lists 4 resources, accepts carries payTo + amount 3000', async () => {
    const res = await makeApp().request('/.well-known/x402');
    expect(res.status).toBe(200);
    const man = await res.json();
    expect(man.x402Version).toBe(2);
    expect(man.resources).toHaveLength(4);
    for (const r of man.resources) {
      expect(r.accepts[0]).toMatchObject({
        scheme: 'exact', network: 'eip155:8453', amount: AMOUNT, payTo: SELLER, asset: USDC_BASE,
      });
    }
    expect(man.resources.map((r) => r.resource)).toEqual(
      expect.arrayContaining([expect.stringMatching(/\/v1\/extract$/), expect.stringMatching(/\/v1\/urlcheck$/)]),
    );
  });
});

function PAID_PATHS_ARRAY() {
  return ['/v1/extract', '/v1/geocode', '/v1/reverse', '/v1/urlcheck'];
}

describe('bare unpaid probes → 402 with payTo in header AND body', () => {
  it.each(PAID_PATHS_ARRAY())('bare unpaid GET %s → 402, price readable in header + body', async (path) => {
    const res = await makeApp().request(path);
    expect(res.status).toBe(402);
    const decoded = decodePaymentHeader(res);
    expect(decoded.x402Version).toBe(2);
    const accept = decoded.accepts[0];
    expect(accept).toMatchObject({ scheme: 'exact', network: 'eip155:8453', amount: AMOUNT, payTo: SELLER, asset: USDC_BASE });
    const body = await res.json();
    expect(body.accepts?.[0]?.payTo).toBe(SELLER);
    expect(body.accepts?.[0]?.amount).toBe(AMOUNT);
  });

  it('unpaid GET with valid params still → 402 (gate first, validation before gate)', async () => {
    const res = await makeApp().request('/v1/geocode?q=Monas,Jakarta');
    expect(res.status).toBe(402);
    expect(decodePaymentHeader(res).accepts[0].amount).toBe(AMOUNT);
  });
});

describe('present-but-invalid params → 400 (pre-gate, no payment-required header)', () => {
  it('extract: bad scheme / garbage url → 400', async () => {
    const ftp = await makeApp().request('/v1/extract?url=ftp://example.com/x');
    expect(ftp.status).toBe(400);
    expect((await ftp.json()).error).toBe('invalid_url');
    const junk = await makeApp().request('/v1/extract?url=not a url');
    expect(junk.status).toBe(400);
    expect(junk.headers.get('payment-required')).toBeNull();
  });

  it('geocode: empty q → 400; reverse: bad lat/lon → 400', async () => {
    const q = await makeApp().request('/v1/geocode?q=%20%20');
    expect(q.status).toBe(400);
    expect((await q.json()).error).toBe('invalid_q');
    const lat = await makeApp().request('/v1/reverse?lat=99&lon=106');
    expect(lat.status).toBe(400);
    expect((await lat.json()).error).toBe('invalid_lat');
    const lon = await makeApp().request('/v1/reverse?lat=1&lon=abc');
    expect(lon.status).toBe(400);
    expect((await lon.json()).error).toBe('invalid_lon');
  });

  it('urlcheck: garbage url → 400; reverse round-trip: valid params still 402 pre-payment', async () => {
    const junk = await makeApp().request('/v1/urlcheck?url=:');
    expect(junk.status).toBe(400);
    const rev = await makeApp().request('/v1/reverse?lat=-6.2&lon=106.8');
    expect(rev.status).toBe(402);
  });

  it('validateGeoParams round-trips: valid input is echoed unchanged for the handler', () => {
    expect(validateGeoParams({ lat: '-6.2', lon: '106.81' })).toEqual({ ok: true, lat: '-6.2', lon: '106.81' });
    expect(validateGeoParams({ q: 'Monas, Jakarta' })).toEqual({ ok: true, q: 'Monas, Jakarta' });
    expect(validateUrlParam('https://ok.example.com/a?b=1').ok).toBe(true);
  });
});

describe('SSRF guard', () => {
  it.each([
    'http://localhost/secret',
    'http://127.0.0.1:8080/admin',
    'http://10.0.0.5/internal',
    'http://192.168.1.1/router',
    'http://172.16.0.9/cloud-meta',
    'http://172.31.255.1/x',
    'http://169.254.169.254/latest/meta-data',
    'http://0.0.0.0/',
    'http://[::1]/',
  ])('refuses %s', async (bad) => {
    const res = await makeApp().request(`/v1/extract?url=${encodeURIComponent(bad)}`);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('blocked_target');
  });

  it('guardUrl unit: private ranges blocked, public host allowed', () => {
    for (const bad of ['http://localhost/', 'http://127.1/', 'http://10.1.2.3/', 'http://[::1]/', 'file:///etc/passwd']) {
      expect(guardUrl(bad).ok).toBe(false);
    }
    expect(guardUrl('https://example.com/page').ok).toBe(true);
  });
});

describe('extract parsing (fixture HTML, no upstream dependency)', () => {
  it('extractFromHtml: drops nav/script/footer, emits markdown headings/lists/links, keeps metadata', () => {
    const r = extractFromHtml(FIXTURES.page, 'https://news.example.com/x');
    expect(r.title).toBe('Example News');
    expect(r.metadata['og:title']).toBe('Example News OG');
    expect(r.metadata.description).toBe('Daily example news digest');
    const md = r.markdown;
    expect(md).toContain('## Markets rally on quiet day');
    expect(md).toContain('- Sector A gained 1.2 percent');
    expect(md).toContain('[full report](https://example.com/full)');
    // nav + script junk gone
    expect(md).not.toContain('tracker');
    for (const junk of ['Home', 'Sports', 'Tech', 'About', 'Privacy', 'Ads', 'Terms', 'tracker']) {
      expect(md).not.toContain(junk);
    }
    expect(r.text).toContain('Stocks climbed modestly today');
    expect(r.text).not.toContain('tracker');
  });

  it('GET /v1/extract with bypass → 200 markdown/text/title/metadata from fixture page', async () => {
    const fetchImpl = mockFetch();
    const res = await makeApp({}, { fetchImpl }).request('/v1/extract?url=https%3A%2F%2Fnews.example.com%2Farticle1', { headers: bypass });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Cache')).toBe('miss');
    const body = await res.json();
    expect(body.title).toBe('Example News');
    expect(body.markdown).toContain('## Markets rally on quiet day');
    expect(body.text).toContain('Stocks climbed modestly');
    expect(body.finalUrl).toContain('news.example.com');
    expect(body.wordCount).toBeGreaterThan(10);
  });
});

describe('geocode / reverse (fixture Nominatim payloads)', () => {
  it('GET /v1/geocode?q= → 200 with lat/lon, display_name, type; UA header sent per Nominatim policy', async () => {
    const fetchImpl = mockFetch();
    const res = await makeApp({}, { fetchImpl }).request('/v1/geocode?q=Monas%2C%20Jakarta', { headers: bypass });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.count).toBe(2);
    expect(body.results[0]).toMatchObject({
      lat: -6.175392, lon: 106.827153, type: 'monument', category: 'tourism',
    });
    expect(body.results[0].display_name).toContain('Jakarta Pusat');
    expect(fetchImpl.calls[0].url).toContain('nominatim.openstreetmap.org/search');
    expect(fetchImpl.calls[0].url).toContain('format=jsonv2');
    expect(fetchImpl.calls[0].init.headers['User-Agent']).toContain('web-tools-api/1.0');
  });

  it('GET /v1/reverse?lat=&lon= → 200 with display_name, type (zoom 18, jsonv2)', async () => {
    const fetchImpl = mockFetch();
    const res = await makeApp({}, { fetchImpl }).request('/v1/reverse?lat=-6.2&lon=106.8', { headers: bypass });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.found).toBe(true);
    expect(body.display_name).toContain('Jalan Medan Merdeka Selatan');
    expect(body.type).toBe('primary');
    expect(body.lat).toBe(-6.2);
    expect(body.lon).toBe(106.8);
    expect(fetchImpl.calls[0].url).toContain('zoom=18');
    expect(fetchImpl.calls[0].url).toContain('/reverse');
  });
});

describe('urlcheck (heuristics + URLhaus fixture)', () => {
  it('heuristicVerdict behaviors: blocklist → DANGEROUS, raw IP/@ → flags, clean → SAFE', async () => {
    const phish = await makeApp().request('/v1/urlcheck?url=https%3A%2F%2Fpaypa1.com%2Flogin', { headers: bypass });
    expect((await phish.json()).verdict).toBe('DANGEROUS');

    const ip = await makeApp().request('/v1/urlcheck?url=http%3A%2F%2F185.220.101.4%2Fpayload.exe', { headers: bypass });
    const ipBody = await ip.json();
    expect(ipBody.verdict).toBe('SUSPICIOUS');
    expect(ipBody.reasons.join(' ')).toContain('raw IP');

    const at = await makeApp().request('/v1/urlcheck?url=http%3A%2F%2Ftrusted-bank.com%40203.0.113.5%2Flogin', { headers: bypass });
    const atBody = await at.json();
    expect(atBody.verdict).toBe('SUSPICIOUS');
    expect(atBody.reasons.join(' ')).toContain("'@'");

    const safe = await makeApp().request('/v1/urlcheck?url=https%3A%2F%2Fexample.com%2Fdocs', { headers: bypass });
    const safeBody = await safe.json();
    expect(safeBody.verdict).toBe('SAFE');
    expect(safeBody.urlhaus.listed).toBe(false);
  });
});

describe('cache and upstream failure behavior', () => {
  it('10-minute TTL cache: second identical call is an X-Cache hit with zero extra upstream fetches', async () => {
    const fetchImpl = mockFetch();
    const app = makeApp({}, { fetchImpl });
    await app.request('/v1/geocode?q=Bandung', { headers: bypass });
    const n = fetchImpl.calls.length;
    expect(n).toBeGreaterThan(0);
    const res2 = await app.request('/v1/geocode?q=Bandung', { headers: bypass });
    expect(res2.headers.get('X-Cache')).toBe('hit');
    expect(fetchImpl.calls.length).toBe(n);
    const res3 = await app.request('/v1/geocode?q=Surabaya', { headers: bypass });
    expect(res3.headers.get('X-Cache')).toBe('miss');
  });

  it('extract upstream 5xx → 502 upstream_error, geocode upstream 5xx → 502, network throw → 502', async () => {
    const dead = mockFetch({ 'news.example.com': 'http503' });
    const r1 = await makeApp({}, { fetchImpl: dead }).request('/v1/extract?url=https%3A%2F%2Fnews.example.com%2Fa', { headers: bypass });
    expect(r1.status).toBe(502);
    expect((await r1.json()).error).toBe('upstream_error');

    const deadGeo = mockFetch({ nominatim: 'http503' });
    const r2 = await makeApp({}, { fetchImpl: deadGeo }).request('/v1/geocode?q=Jakarta', { headers: bypass });
    expect(r2.status).toBe(502);
    expect((await r2.json()).error).toBe('upstream_error');

    const net = mockFetch({ 'news.example.com': 'throw' });
    const r3 = await makeApp({}, { fetchImpl: net }).request('/v1/extract?url=https%3A%2F%2Fnews.example.com%2Fa', { headers: bypass });
    expect(r3.status).toBe(502);
    expect((await r3.json()).error).toBe('upstream_unavailable');
  });

  it('unknown /v1 path → 404 not_found', async () => {
    const res = await makeApp().request('/v1/nope');
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('not_found');
  });
});

describe('config sanity', () => {
  it('workerConfig pins payTo, USDC Base, facilitator, price and amount', () => {
    expect(workerConfig).toMatchObject({
      sellerAddress: SELLER,
      usdcAddress: USDC_BASE,
      network: 'eip155:8453',
      facilitatorUrl: 'https://api.circle.com/v1/facilitator/x402',
      price: PRICE,
      amount: AMOUNT,
    });
  });
});
