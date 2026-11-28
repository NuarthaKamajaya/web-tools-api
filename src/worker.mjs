// Cloudflare Worker entry — Web Tools API.
// Hono + @x402/hono (x402 v2, Circle facilitator) + @x402/evm ExactEvmScheme.
// Same architecture as bsc-mint-radar branch `workers` / indo-data-api, including
// the payTo-in-402 wrapper (SDK omits payTo; inject it into header + body here).
import { Hono } from 'hono';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { buildOpenApi } from './openapi.mjs';
import {
  extractUrl, geocode, reverseGeocode, urlCheck,
  validateUrlParam, validateGeoParams,
} from './tools.mjs';

export const workerConfig = {
  network: 'eip155:8453',
  sellerAddress: '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512',
  price: '$0.003',
  amount: '3000', // $0.003 in USDC (6 decimals)
  usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC on Base
  facilitatorUrl: 'https://facilitator.payai.network',
  cacheTtlMs: 600000, // 10 minutes
  publicBaseUrl: 'https://web-tools-api.kamajaya-agents.workers.dev',
};

const PAID_PATHS = ['/v1/extract', '/v1/geocode', '/v1/reverse', '/v1/urlcheck'];

/** Simple TTL cache (10 min). Key = path + normalized query. */
function createCache(ttlMs) {
  const map = new Map();
  return {
    async get(key, loader) {
      const hit = map.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return { value: hit.value, state: 'hit' };
      const value = await loader();
      map.set(key, { value, at: Date.now() });
      if (map.size > 100) map.delete(map.keys().next().value);
      return { value, state: 'miss' };
    },
  };
}

/**
 * Build the Hono app.
 * @param {object} [config] overrides merged over workerConfig
 * @param {object} [deps] injectable for tests: fetchImpl, facilitator,
 *   bypassHeader/bypassValue
 */
// Custom facilitator — plain fetch (HTTPFacilitatorClient 525 di workerd, plain fetch OK)
function plainFacilitator(baseUrl, fallbackUrls = []) {
  const bases = [baseUrl, ...fallbackUrls].filter(Boolean);
  const post = async (path, payload) => {
    let lastErr;
    for (const base of bases) {
      try {
        const r = await fetch(base + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(25000),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`facilitator ${path} failed (${r.status})`);
        return data;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr ?? new Error(`facilitator ${path} failed`);
  };
  return {
    async getSupported() {
      let lastErr;
      for (const base of bases) {
        try {
          const r = await fetch(base + '/supported', { signal: AbortSignal.timeout(15000) });
          if (!r.ok) throw new Error(`facilitator supported failed (${r.status})`);
          return r.json();
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr ?? new Error('facilitator supported failed');
    },
    async verify(paymentPayload, paymentRequirements) {
      return post('/verify', { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
    },
    async settle(paymentPayload, paymentRequirements) {
      return post('/settle', { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
    },
  };
}

export function createWorkerApp(config = {}, deps = {}) {
  const cfg = { ...workerConfig, ...config };
  const fetchImpl = deps.fetchImpl ?? fetch;

  const facilitator = deps.facilitator ?? plainFacilitator(cfg.facilitatorUrl, ['https://facilitator.ultravioletadao.xyz', 'https://x402.dexter.cash']);
  const resourceServer = new x402ResourceServer(facilitator)
    .register(cfg.network, new ExactEvmScheme());
  let initPromise = null;
  const ensureInit = () => {
    if (!initPromise) {
      initPromise = resourceServer.initialize();
      initPromise.catch(() => { initPromise = null; });
    }
    return initPromise;
  };

  const acceptsWire = {
    scheme: 'exact',
    network: cfg.network,
    amount: cfg.amount,
    asset: cfg.usdcAddress,
    payTo: cfg.sellerAddress,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD Coin', version: '2' },
  };
  const unpaidBody = () => ({
    contentType: 'application/json',
    body: { x402Version: 2, error: 'Payment required', accepts: [acceptsWire] },
  });
  const routeCfg = (description) => ({
    accepts: {
      scheme: 'exact',
      price: cfg.price,
      network: cfg.network,
      payTo: cfg.sellerAddress,
    },
    description,
    mimeType: 'application/json',
    unpaidResponseBody: unpaidBody,
  });
  const paymentMw = paymentMiddleware(
    {
      'GET /v1/extract': routeCfg('Web Tools API — fetch URL, extract main content → markdown + plain text + title + metadata'),
      'GET /v1/geocode': routeCfg('Web Tools API — address/place → coordinates via Nominatim (OpenStreetMap)'),
      'GET /v1/reverse': routeCfg('Web Tools API — coordinates → address via Nominatim reverse (zoom 18)'),
      'GET /v1/urlcheck': routeCfg('Web Tools API — URL safety check: URLhaus database + heuristics → SAFE/SUSPICIOUS/DANGEROUS'),
    },
    resourceServer,
    undefined,
    undefined,
    deps.syncFacilitatorOnStart ?? false,
  );

  const cache = createCache(cfg.cacheTtlMs);

  const app = new Hono();

  // ---- Free routes ----
  app.get('/health', (c) => c.json({
    status: 'ok',
    version: '1.0.0',
    runtime: 'cloudflare-workers',
    paidEndpoints: PAID_PATHS,
    price: cfg.price,
    network: cfg.network,
  }));

  app.get('/openapi.json', (c) => c.json(buildOpenApi(cfg)));

  app.get('/.well-known/x402', (c) => {
    const base = c.env?.PUBLIC_ORIGIN ?? cfg.publicBaseUrl;
    const resource = (path, description) => ({
      resource: `${base}${path}`,
      method: 'GET',
      description,
      accepts: [acceptsWire],
    });
    return c.json({
      x402Version: 2,
      resources: [
        resource('/v1/extract', 'Fetch a public URL and extract the main content: markdown, plain text, title and metadata (drops nav/ads/script; 50k char cap; SSRF-guarded)'),
        resource('/v1/geocode', 'Address or place name → up to 5 coordinates via Nominatim (OpenStreetMap jsonv2): lat/lon, display_name, type'),
        resource('/v1/reverse', 'lat/lon → address via Nominatim reverse (jsonv2, zoom 18): display_name, type, address parts'),
        resource('/v1/urlcheck', 'URL safety verdict SAFE/SUSPICIOUS/DANGEROUS via URLhaus database lookup + heuristics (blocklist, raw IP, @, punycode, risky TLDs)'),
      ],
    });
  });

  // ---- Paid routes ----
  // Validation BEFORE the payment gate: bare unpaid probe (no param) → 402 so
  // crawlers read the price; present-but-invalid param → honest 400.
  app.use('/v1/*', async (c, next) => {
    const p = c.req.path;
    if (p === '/v1/extract' || p === '/v1/urlcheck') {
      const v = validateUrlParam(c.req.query('url'));
      if (v.error) return c.json(v, 400);
      c.set('targetUrl', c.req.query('url'));
    } else if (p === '/v1/geocode') {
      const v = validateGeoParams({ q: c.req.query('q') });
      if (v.error) return c.json(v, 400);
      c.set('geoQuery', v.q ?? null);
    } else if (p === '/v1/reverse') {
      const v = validateGeoParams({ lat: c.req.query('lat'), lon: c.req.query('lon') });
      if (v.error) return c.json(v, 400);
      c.set('revLat', v.lat ?? null);
      c.set('revLon', v.lon ?? null);
    } else if (!PAID_PATHS.includes(p)) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (deps.bypassHeader) {
      const v = c.req.header(deps.bypassHeader);
      if (v && (!deps.bypassValue || v === deps.bypassValue)) return next();
    }
    await ensureInit();
    return paymentMw(c, next);
  });

  const cachedJson = async (c, key, loader) => {
    try {
      const { value, state } = await cache.get(key, loader);
      c.header('X-Cache', state);
      return c.json(value);
    } catch (e) {
      return c.json({ error: e.code ?? 'upstream_unavailable', message: e.message }, e.status ?? 502);
    }
  };

  app.get('/v1/extract', (c) =>
    cachedJson(c, `extract:${c.get('targetUrl')}`, () => extractUrl(c.get('targetUrl'), fetchImpl)));

  app.get('/v1/geocode', (c) => {
    const q = c.get('geoQuery');
    if (!q) return c.json({ error: 'missing_params', message: 'Provide ?q=Monas,Jakarta' }, 400);
    return cachedJson(c, `geocode:${q}`, () => geocode(q, fetchImpl));
  });

  app.get('/v1/reverse', (c) => {
    const lat = c.get('revLat');
    const lon = c.get('revLon');
    if (lat === null || lon === null) {
      return c.json({ error: 'missing_params', message: 'Provide ?lat=&lon=' }, 400);
    }
    return cachedJson(c, `reverse:${lat},${lon}`, () => reverseGeocode(lat, lon, fetchImpl));
  });

  app.get('/v1/urlcheck', (c) =>
    cachedJson(c, `urlcheck:${c.get('targetUrl')}`, () => urlCheck(c.get('targetUrl'), fetchImpl)));

  return app;
}

// CIRCLE_API_KEY is a Worker secret (`npx wrangler secret put CIRCLE_API_KEY`) —
// never stored in this repo.
const authFor = (apiKey) => () => ({
  verify: { Authorization: `Bearer ${apiKey}` },
  settle: { Authorization: `Bearer ${apiKey}` },
});

// Directory crawlers (PayAPI/agent402/minia2a) read payTo from the 402 JSON
// body, but the SDK payload omits it — rewrite the final 402 response here
// (bsc-mint-radar commit 8f3f34e pattern: fix both the base64url
// PAYMENT-REQUIRED header payload and the JSON body mirror).
const withPayToInBody = async (response, sellerAddress) => {
  if (!response || response.status !== 402) return response;
  try {
    const headers = new Headers(response.headers);
    const hdr = headers.get('payment-required');
    if (hdr) {
      try {
        const b64 = hdr.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (hdr.length % 4)) % 4);
        const decoded = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
        let changed = false;
        for (const a of decoded?.accepts ?? []) {
          if (a.payTo !== sellerAddress) { a.payTo = sellerAddress; changed = true; }
        }
        if (changed) {
          const bin = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64');
          headers.set('payment-required', bin.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
        }
      } catch { /* header stays as-is */ }
    }
    const payload = await response.json();
    let changed = false;
    for (const a of payload?.accepts ?? []) {
      if (a.payTo !== sellerAddress) { a.payTo = sellerAddress; changed = true; }
    }
    headers.delete('content-length');
    return new Response(JSON.stringify(payload), { status: 402, headers });
  } catch {
    return response;
  }
};

export default {
  async fetch(request, env, ctx) {
    const app = createWorkerApp({
      ...(env.SELLER_ADDRESS ? { sellerAddress: env.SELLER_ADDRESS } : {}),
      ...(env.FACILITATOR_URL ? { facilitatorUrl: env.FACILITATOR_URL } : {}),
      ...(env.PUBLIC_BASE_URL ? { publicBaseUrl: env.PUBLIC_BASE_URL } : {}),
    }, {
      facilitatorAuth: env.CIRCLE_API_KEY ? authFor(env.CIRCLE_API_KEY) : undefined,
    });
    const seller = env.SELLER_ADDRESS || '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512';
    return withPayToInBody(await app.fetch(request, env, ctx), seller);
  },
};
