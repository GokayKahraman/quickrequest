// Vercel serverless function: forwards a request described in JSON and returns the response as JSON.
// The browser can't call arbitrary APIs directly because of CORS, so the UI sends requests through here.
import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_RESPONSE_BYTES = 3 * 1024 * 1024; // Vercel caps function responses at 4.5 MB
const MAX_REDIRECTS = 10;
const MAX_TIMEOUT = 55_000;
const STRIP_REQUEST_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive',
  'upgrade', 'proxy-connection', 'te', 'trailer', 'expect',
]);
const TEXT_TYPES = /^(text\/|application\/([\w.+-]*\+)?(json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|x-yaml|csv)|image\/svg\+xml)/i;

// ---- SSRF guard: refuse private, loopback and link-local destinations ----
const ipv4ToInt = (ip) => ip.split('.').reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;
const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([base, bits]) => {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return [(ipv4ToInt(base) & mask) >>> 0, mask];
});

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    return V4_BLOCKED.some(([base, mask]) => ((n & mask) >>> 0) === base);
  }
  const l = ip.toLowerCase();
  if (l === '::' || l === '::1') return true;
  const mapped = l.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  return /^(fc|fd|fe[89ab])/.test(l);
}

async function assertPublicHost(url) {
  if (process.env.ALLOW_PRIVATE_HOSTS === '1') return;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new Error('Requests to localhost are not allowed through the proxy. Turn off "Send via proxy" in Settings to call a local API from your browser.');
  }
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  for (const { address } of addrs) {
    if (isPrivateIp(address)) {
      throw new Error(`"${host}" resolves to a private address (${address}). Turn off "Send via proxy" in Settings to call it from your browser.`);
    }
  }
}

// ---- helpers ----
async function readJson(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);
  if (Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString('utf8'));
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function reply(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

function buildBody(body, headers, method) {
  if (!body || body.type === 'none' || method === 'GET' || method === 'HEAD') return undefined;
  if (body.type === 'text') return body.text ?? '';
  if (body.type === 'base64') return Buffer.from(body.data || '', 'base64');
  if (body.type === 'formdata') {
    headers.delete('content-type'); // fetch sets multipart boundary itself
    const fd = new FormData();
    for (const f of body.fields || []) {
      if (f.type === 'file') {
        fd.append(f.key, new Blob([Buffer.from(f.data || '', 'base64')], { type: f.fileType || 'application/octet-stream' }), f.fileName || 'file');
      } else fd.append(f.key, f.value ?? '');
    }
    return fd;
  }
  return undefined;
}

async function readLimited(response, limit) {
  if (!response.body) return { buf: Buffer.alloc(0), truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      chunks.push(value.subarray(0, value.length - (total - limit)));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
  }
  return { buf: Buffer.concat(chunks), truncated };
}

function describeError(e, timeout) {
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return `Request timed out after ${timeout} ms.`;
  const c = e?.cause;
  if (c?.code === 'ENOTFOUND') return `Could not resolve host (${c.hostname || 'ENOTFOUND'}).`;
  if (c?.code === 'ECONNREFUSED') return 'Connection refused by the server.';
  if (c?.code === 'ECONNRESET') return 'Connection was reset by the server.';
  if (c?.code && /CERT|SSL|TLS/i.test(c.code)) return `TLS/SSL error: ${c.code}${c.message ? ` — ${c.message}` : ''}`;
  if (c?.message) return `${e.message}: ${c.message}`;
  return e?.message || String(e);
}

// ---- handler ----
export default async function handler(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { error: 'Use POST.' });

  let p;
  try { p = await readJson(req); } catch { return reply(res, 400, { error: 'Invalid JSON payload.' }); }

  const timeout = Math.min(Math.max(Number(p.timeout) || 30_000, 1000), MAX_TIMEOUT);
  const started = performance.now();
  try {
    let url = new URL(p.url);
    if (!/^https?:$/.test(url.protocol)) throw new Error('Only http and https URLs are supported.');
    let method = String(p.method || 'GET').toUpperCase();

    const headers = new Headers();
    for (const [k, v] of p.headers || []) {
      if (!k || STRIP_REQUEST_HEADERS.has(k.toLowerCase())) continue;
      try { headers.append(k, v ?? ''); } catch (e) { throw new Error(`Invalid header "${k}": ${e.message}`); }
    }
    if (!headers.has('user-agent')) headers.set('User-Agent', 'QuickRequest/1.0');
    let body = buildBody(p.body, headers, method);

    const signal = AbortSignal.timeout(timeout);
    let response;
    let redirects = 0;
    for (;;) {
      await assertPublicHost(url);
      response = await fetch(url, { method, headers, body, redirect: 'manual', signal });
      const loc = response.headers.get('location');
      if (p.followRedirects !== false && [301, 302, 303, 307, 308].includes(response.status) && loc) {
        if (++redirects > MAX_REDIRECTS) throw new Error(`Too many redirects (>${MAX_REDIRECTS}).`);
        await response.body?.cancel().catch(() => {});
        const next = new URL(loc, url);
        if (next.origin !== url.origin) { headers.delete('authorization'); headers.delete('cookie'); }
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST')) {
          if (method !== 'HEAD') method = 'GET';
          body = undefined;
          headers.delete('content-type');
        }
        url = next;
        continue;
      }
      break;
    }

    const { buf, truncated } = await readLimited(response, MAX_RESPONSE_BYTES);
    const time = performance.now() - started;
    const ct = response.headers.get('content-type') || '';
    const isText = TEXT_TYPES.test(ct) || (!ct && !buf.subarray(0, 1024).includes(0));
    const respHeaders = [];
    response.headers.forEach((v, k) => { if (k !== 'set-cookie') respHeaders.push([k, v]); });
    for (const c of response.headers.getSetCookie?.() || []) respHeaders.push(['set-cookie', c]);

    return reply(res, 200, {
      status: response.status,
      statusText: response.statusText,
      url: url.toString(),
      redirected: redirects > 0,
      headers: respHeaders,
      time,
      size: buf.length,
      truncated,
      isText,
      body: isText ? buf.toString('utf8') : buf.toString('base64'),
    });
  } catch (e) {
    return reply(res, 200, { error: describeError(e, timeout), time: performance.now() - started });
  }
}
