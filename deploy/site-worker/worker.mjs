/**
 * The pages themselves from the Cloudflare location nearest the visitor (docs/RUNBOOK.md 13d): the console's one page
 * and the public website's. Scripts, styles and pictures are cached by Cloudflare as they are; /api never comes here.
 * A kept page is shown at once and a newer one fetched behind it, so a deploy needs no step of its own.
 */
const FRESH_MS = 60_000;
const KEEP_SECONDS = 86_400;
const AT = "x-aio-at", BROWSER = "x-aio-browser";

/** The one address a page is kept under, or null for what is not one of these pages. */
export function pageOf(url, acceptLanguage, env) {
  if (/\.[^/]*$/.test(url.pathname)) return null;
  // Every console route is the same index.html, which reads the address itself.
  if (url.hostname === env.CONSOLE_HOST) return `${url.origin}/`;
  if (url.hostname === env.SITE_HOST) return `${url.origin}${url.pathname}?lang=${language(url.searchParams.get("lang"), acceptLanguage)}`;
  return null;
}

/** As the website chooses (clawpage src/lib/lang.ts, resolveLandingLanguagePure): ?lang=, else the browser's first known one. */
export function language(asked, accepted) {
  const known = (tag) => {
    const lower = tag.trim().toLowerCase();
    if (/^zh(-|$)/.test(lower)) return /^zh-(hant|tw|hk|mo)\b/.test(lower) ? "zh-TW" : "zh-CN";
    return ["en", "es", "ja"].find((l) => lower === l || lower.startsWith(`${l}-`)) ?? null;
  };
  const ranked = (accepted ?? "").split(",").map((part, index) => {
    const [tag, ...params] = part.split(";");
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const weight = q ? Number(q.slice(2)) : 1;
    return { tag, index, weight: Number.isFinite(weight) ? weight : 0 };
  }).filter((entry) => entry.weight > 0).sort((a, b) => b.weight - a.weight || a.index - b.index);
  return known(asked ?? "") ?? ranked.map((entry) => known(entry.tag)).find(Boolean) ?? "en";
}

export default {
  async fetch(request, env, ctx) {
    // Whatever goes wrong here, the request goes on to the server as if this Worker were not there.
    ctx.passThroughOnException();
    const page = request.method === "GET" ? pageOf(new URL(request.url), request.headers.get("accept-language"), env) : null;
    if (!page) return fetch(request);
    // A reload, and the console asking which build is deployed (sw.js, boot.js, staleBuild.ts), want the server's own.
    const wantsNew = /no-cache|no-store|max-age=0/.test(request.headers.get("cache-control") ?? "");
    const kept = wantsNew ? undefined : await caches.default.match(page);
    if (!kept) return (await load(page, ctx)) ?? fetch(request);
    if (Date.now() - Number(kept.headers.get(AT)) > FRESH_MS) ctx.waitUntil(load(page, ctx).catch(() => undefined));
    return shown(kept, "hit");
  },
};

/** The page from the server, kept for the next visitor here; null when it is not a plain page. */
async function load(page, ctx) {
  // Asked for without the visitor's cookies or address, so nothing of theirs can be in what is kept.
  const response = await fetch(page, { headers: { accept: "text/html" }, redirect: "manual" });
  if (response.status !== 200 || response.headers.has("set-cookie") || !(response.headers.get("content-type") ?? "").startsWith("text/html")) return null;
  const headers = new Headers(response.headers);
  for (const name of ["content-encoding", "content-length", "cf-cache-status", "age"]) headers.delete(name);
  headers.set(BROWSER, headers.get("cache-control") ?? "no-cache");
  headers.set(AT, String(Date.now()));
  headers.set("cache-control", `public, max-age=${KEEP_SECONDS}`);
  headers.delete("vary");
  const copy = new Response(await response.text(), { headers });
  ctx.waitUntil(caches.default.put(page, copy.clone()));
  return shown(copy, "miss");
}

/** Browsers get the server's own caching rules, not the ones the copy here is kept by. */
function shown(copy, how) {
  const headers = new Headers(copy.headers);
  headers.set("cache-control", headers.get(BROWSER) ?? "no-cache");
  if (/max-age=[1-9]/.test(headers.get("cache-control"))) headers.set("vary", "Accept-Language");
  for (const name of [BROWSER, AT, "age", "cf-cache-status"]) headers.delete(name);
  headers.set("x-aio-cache", how);
  return new Response(copy.body, { headers });
}
