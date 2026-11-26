// OpenAPI 3.1 document for agent discovery (paid endpoints carry x-payment-info).
export function buildOpenApi(config) {
  const price = config.price ?? '$0.003';
  const pay = (desc) => ({
    price,
    protocol: 'x402',
    network: config.network ?? 'eip155:8453',
    asset: 'USDC',
    payTo: config.sellerAddress,
    description: desc,
  });
  const paidResponses = {
    200: { description: 'Data payload (JSON)' },
    400: { description: 'Present-but-invalid query parameter (incl. SSRF-blocked targets)' },
    402: { description: 'Payment required (x402 v2, USDC on Base)' },
    502: { description: 'Upstream unavailable' },
  };
  return {
    openapi: '3.1.0',
    info: {
      title: 'Web Tools API',
      version: '1.0.0',
      description:
        'Agent web tools: URL → markdown/text extraction, forward & reverse geocoding (Nominatim/OpenStreetMap), and URL safety checking (URLhaus + heuristics). Paid per request in USDC on Base via x402 v2. Cached 10 minutes, keyless.',
      'x-x402-price': price,
    },
    servers: [{ url: config.publicBaseUrl ?? 'https://web-tools-api.kamajaya-agents.workers.dev' }],
    paths: {
      '/v1/extract': {
        get: {
          operationId: 'extract',
          summary: 'Fetch a URL and extract main content → markdown + plain text + title + metadata',
          description: 'Fetches a public http(s) URL and extracts the main readable content as markdown, plain text, title and metadata. Drops script/style/nav/header/footer/aside and high-link-density blocks (ad menus). Text capped at 50,000 chars; upstream fetch timeout 15 s. Private IP / localhost targets are refused (SSRF guard). Public content only. Cached 10 minutes. Paid: x402 USDC on Base.',
          parameters: [
            { name: 'url', in: 'query', required: true, schema: { type: 'string' }, description: 'Public http(s) URL to extract (private IPs / localhost refused)' },
          ],
          'x-payment-info': pay('URL → markdown/text extraction'),
          responses: paidResponses,
        },
      },
      '/v1/geocode': {
        get: {
          operationId: 'geocode',
          summary: 'Address / place name → coordinates (Nominatim)',
          description: 'Forward geocoding via Nominatim (OpenStreetMap, jsonv2): up to 5 candidates with lat/lon, display_name, type/category, importance. Nominatim usage policy: max 1 req/s — responses are cached 10 minutes per query. Paid: x402 USDC on Base.',
          parameters: [
            { name: 'q', in: 'query', required: true, schema: { type: 'string' }, description: 'Free-text place or address, e.g. "Monas, Jakarta"' },
          ],
          'x-payment-info': pay('Forward geocoding (Nominatim)'),
          responses: paidResponses,
        },
      },
      '/v1/reverse': {
        get: {
          operationId: 'reverseGeocode',
          summary: 'Coordinates → address (Nominatim reverse, zoom 18)',
          description: 'Reverse geocoding via Nominatim (OpenStreetMap, jsonv2, zoom 18): lat/lon → display_name, type/category, address details. Cached 10 minutes per coordinate. Paid: x402 USDC on Base.',
          parameters: [
            { name: 'lat', in: 'query', required: true, schema: { type: 'number' }, description: 'Latitude, [-90, 90]' },
            { name: 'lon', in: 'query', required: true, schema: { type: 'number' }, description: 'Longitude, [-180, 180]' },
          ],
          'x-payment-info': pay('Reverse geocoding (Nominatim)'),
          responses: paidResponses,
        },
      },
      '/v1/urlcheck': {
        get: {
          operationId: 'urlCheck',
          summary: 'Is this URL safe? URLhaus database + heuristics → SAFE/SUSPICIOUS/DANGEROUS',
          description: 'Checks a URL against the URLhaus malware database (public POST /v1/url/ lookup, no key) and applies heuristics: hardcoded phishing blocklist, raw-IP hostname, \'@\' userinfo, punycode, risky TLDs, credential keywords over plain http. Returns SAFE/SUSPICIOUS/DANGEROUS with reasons. Verdicts are heuristics, not full threat intel. Cached 10 minutes. Paid: x402 USDC on Base.',
          parameters: [
            { name: 'url', in: 'query', required: true, schema: { type: 'string' }, description: 'http(s) URL to check' },
          ],
          'x-payment-info': pay('URL safety check (URLhaus + heuristics)'),
          responses: paidResponses,
        },
      },
    },
  };
}
