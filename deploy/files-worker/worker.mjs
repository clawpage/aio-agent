/**
 * The private attachment bucket's only door (docs/RUNBOOK.md 13c). The control plane signs a link
 * (src/control/objects.ts); this Worker checks it at the Cloudflare location nearest the visitor, then reads or
 * writes that one object. What it reads is kept in that location's cache, which nobody reaches without a link.
 */
const PREFIX = "/aio/";
const DAY = 86_400;
/** Shown in place; everything else is only ever saved, so nothing from a workspace runs on this origin. */
const INLINE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|(audio|video)\/[\w.+-]+)$/;

const encoder = new TextEncoder();
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
const bytes = (text) => Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
const signingKey = (env) => crypto.subtle.importKey("raw", encoder.encode(env.SIGNING_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

function cors(env, request) {
  const origin = request.headers.get("origin");
  return origin && env.ALLOWED_ORIGINS.split(" ").includes(origin) ? { "access-control-allow-origin": origin, vary: "origin" } : {};
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const headers = cors(env, request);
    const refuse = (status) => new Response(null, { status, headers: { ...headers, "cache-control": "no-store" } });
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...headers, "access-control-allow-methods": "GET, PUT", "access-control-allow-headers": "content-type", "access-control-max-age": String(DAY) } });
    }
    if (!url.pathname.startsWith(PREFIX)) return refuse(404);
    const key = url.pathname.slice(PREFIX.length);
    const [expires, size, type, name, signature] = ["e", "n", "t", "d", "s"].map((p) => url.searchParams.get(p) ?? "");
    if (!/^[\w/-]+$/.test(key) || !/^\d{10}$/.test(expires) || !/^[0-9a-f]{64}$/.test(signature)) return refuse(400);
    const secret = await signingKey(env);
    const signed = [request.method, key, expires, size, type, name].map(encodeURIComponent).join("\n");
    if (!await crypto.subtle.verify("HMAC", secret, bytes(signature), encoder.encode(signed)) || Number(expires) * 1000 < Date.now()) return refuse(403);

    try {
      if (request.method === "PUT") {
        if (!request.body || (size && request.headers.get("content-length") !== size)) return refuse(400);
        await env.BUCKET.put(key, request.body, { httpMetadata: { contentType: request.headers.get("content-type") ?? "application/octet-stream" } });
        return new Response(null, { status: 200, headers });
      }
      if (request.method === "DELETE") {
        await env.BUCKET.delete(key);
        return new Response(null, { status: 204, headers });
      }
      if (request.method === "HEAD") {
        const kept = await env.BUCKET.head(key);
        return kept ? new Response(null, { headers: { ...headers, "content-type": kept.httpMetadata?.contentType ?? "application/octet-stream" } }) : refuse(404);
      }
      if (request.method !== "GET") return refuse(405);
      // The cache's name for it holds a part only the key's holder can work out: should this Worker ever be
      // bypassed, the plain address finds nothing.
      const cacheKey = new URL(`${PREFIX}cache/${hex(await crypto.subtle.sign("HMAC", secret, encoder.encode(`cache:${key}`)))}`, url).href;
      const range = request.headers.get("range");
      const found = await caches.default.match(new Request(cacheKey, range ? { headers: { range } } : {}));
      return shown(found ?? await read(key, cacheKey, range, env, ctx), { type, name, headers, hit: Boolean(found) });
    } catch (err) {
      console.error(JSON.stringify({ msg: "file request failed", method: request.method, error: String(err?.message ?? err) }));
      return refuse(502);
    }
  },
};

async function read(key, cacheKey, range, env, ctx) {
  const wanted = /^bytes=(\d*)-(\d*)$/.exec(range ?? "");
  const partial = wanted && (wanted[1] || wanted[2]);
  let object;
  if (partial) {
    const head = await env.BUCKET.head(key);
    if (!head) return new Response(null, { status: 404 });
    const start = wanted[1] ? Number(wanted[1]) : Math.max(0, head.size - Number(wanted[2]));
    const end = wanted[1] && wanted[2] ? Math.min(Number(wanted[2]), head.size - 1) : head.size - 1;
    if (start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${head.size}` } });
    object = await env.BUCKET.get(key, { range: { offset: start, length: end - start + 1 } });
    if (!object) return new Response(null, { status: 404 });
    return new Response(object.body, { status: 206, headers: { "content-type": head.httpMetadata?.contentType ?? "", "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${head.size}` } });
  }
  object = await env.BUCKET.get(key);
  if (!object) return new Response(null, { status: 404 });
  const response = new Response(object.body, { headers: { "content-type": object.httpMetadata?.contentType ?? "application/octet-stream", "content-length": String(object.size), "cache-control": `public, max-age=${DAY}` } });
  // Uploads on their way to a workspace are read once.
  if (!key.startsWith("up/")) ctx.waitUntil(caches.default.put(cacheKey, response.clone()).catch(() => undefined));
  return response;
}

function shown(response, { type, name, headers, hit }) {
  const out = new Response(response.body, response);
  if (!response.ok) { out.headers.set("cache-control", "no-store"); for (const [k, v] of Object.entries(headers)) out.headers.set(k, v); return out; }
  const served = type || out.headers.get("content-type") || "application/octet-stream";
  const inline = !name && INLINE.test(served);
  const set = {
    ...headers,
    "content-type": inline ? served : "application/octet-stream",
    "content-disposition": inline ? "inline" : `attachment${name ? `; filename*=UTF-8''${encodeURIComponent(name)}` : ""}`,
    "cache-control": "private, max-age=21600",
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "referrer-policy": "no-referrer",
    "x-aio-cache": hit ? "hit" : "miss",
  };
  for (const [k, v] of Object.entries(set)) out.headers.set(k, v);
  return out;
}
