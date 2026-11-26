# Web Tools API

Agent web tools as a paid API on Cloudflare Workers. Payments via **x402 v2**: **$0.003 USDC on Base** (`eip155:8453`, USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, amount `3000`, 6 decimals) to `0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512`, verified/settled through the **Circle facilitator** (`https://api.circle.com/v1/facilitator/x402`, auth via the `CIRCLE_API_KEY` Worker secret).

Same architecture as `indo-data-api` / `bsc-mint-radar` (branch `workers`): Hono + `@x402/hono` + `ExactEvmScheme`, with the `withPayToInBody` wrapper that fixes the SDK's 402 payload so `payTo` appears both in the base64url `PAYMENT-REQUIRED` header and the JSON body mirror (directory crawlers read the body).

## Paid endpoints

| Endpoint | Params | What it does |
|---|---|---|
| `GET /v1/extract` | `?url=` | Fetch a public http(s) URL and extract main content → **markdown + plain text + title + metadata**. Drops `script/style/nav/header/footer/aside` and high-link-density blocks (ad menus). Text capped at 50,000 chars; fetch timeout 15 s. |
| `GET /v1/geocode` | `?q=` | Address/place → up to 5 coordinates via **Nominatim** (`jsonv2`): lat/lon, display_name, type, category, importance. |
| `GET /v1/reverse` | `?lat=&lon=` | Coordinates → address via Nominatim reverse (`jsonv2`, zoom 18). |
| `GET /v1/urlcheck` | `?url=` | URL safety: **URLhaus** database lookup (public `POST https://urlhaus-api.abuse.ch/v1/url/`, no key) + heuristics → `SAFE / SUSPICIOUS / DANGEROUS` with reasons. |

## Free endpoints

- `GET /health` — status, paid endpoint list, price, network.
- `GET /openapi.json` — OpenAPI 3.1 with `x-payment-info` on all 4 paid paths.
- `GET /.well-known/x402` — x402 v2 manifest listing the 4 paid resources.

## Behavior contract

- **Validation before the payment gate**: bare probe (no params) → `402` with the full price payload readable in header + body; present-but-invalid param → `400` (no `PAYMENT-REQUIRED` header). Invalid dates/params round-trip correctly.
- **SSRF guard** (`/v1/extract`, `/v1/urlcheck`): rejects non-http(s) schemes and private/localhost targets with `400 blocked_target` — localhost, `127.0.0.0/8`, `10/8`, `192.168/16`, `172.16–31`, `169.254/16` (cloud metadata), `0.0.0.0`, `[::1]`, IPv6 literals, unique-local/link-local ranges, CGNAT.
- **Cache**: 10-minute TTL per input (in-memory Map, `X-Cache: hit|miss`). Nominatim and URLhaus calls are only made on cache misses.
- **Upstream failures**: upstream 5xx / network errors → clean `502 upstream_error | upstream_unavailable`.

## Honest limitations

- **urlcheck verdicts are heuristics, not full threat intel.** URLhaus is a malware-distribution database (not general phishing), and the hardcoded blocklist + heuristics (raw-IP hostnames, `'@'` userinfo, punycode, risky TLDs, credential keywords over plain http) produce false positives and negatives. Do not treat `SAFE` as a guarantee.
- **Nominatim usage policy**: max **1 request/second** per client, plus required `User-Agent` identifying the operator. The 10-minute cache is mandatory to stay within that budget; this deployment is not suitable for bulk geocoding. The UA string is in `src/tools.mjs` (`UA`) — replace the placeholder contact with real operator contact info before deploying publicly.
- **extract** fetches **public content only** (no paywall/auth bypass), trusts upstream `Content-Type`, and the parser is a lightweight regex/token heuristic — complex pages may yield imperfect markdown. There is no JS rendering; SPA pages return whatever static HTML they ship.

## Deploy

```bash
npm install
npx wrangler login
npx wrangler secret put CIRCLE_API_KEY   # facilitator verify/settle auth
npx wrangler deploy                      # uses wrangler.jsonc
npx wrangler dev                         # local dev
```

`FACILITATOR_URL` is a public var in `wrangler.jsonc`; `SELLER_ADDRESS` / `PUBLIC_BASE_URL` are optional env overrides baked to defaults in `src/worker.mjs`. No secrets are stored in the repo.

## Tests

```bash
npm test    # vitest: 31 tests, no network (stub facilitator + mocked fetch)
```

Covers: bare probe → 402 per endpoint (payTo in header AND body), invalid params → 400, SSRF guard (9 private/localhost variants), health/openapi/manifest, 10-min cache, extract fixture parsing (nav/script/footer dropped, markdown out), geocode/reverse fixture parsing incl. required Nominatim UA, urlcheck heuristics (blocklist → DANGEROUS, raw IP/@ → SUSPICIOUS, clean → SAFE), upstream 5xx/throw → 502, config pinning.
