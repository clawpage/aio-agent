import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { language, pageOf } from "../../deploy/site-worker/worker.mjs";

const env = { CONSOLE_HOST: "console.example.com", SITE_HOST: "example.com" };
const kept = new Map<string, Response>();
let waiting: Promise<unknown>[] = [];
let asked: Array<{ url: string; cookie: string | null }> = [];
let origin: () => Response;

const get = (url: string, headers: Record<string, string> = {}, method = "GET") =>
  worker.fetch(new Request(url, { headers, method }), env, { waitUntil: (p) => { waiting.push(p); }, passThroughOnException: () => undefined });
const settle = async () => { while (waiting.length) await Promise.all(waiting.splice(0)); };

beforeEach(() => {
  kept.clear(); waiting = []; asked = [];
  origin = () => new Response("build 1", { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "content-security-policy": "default-src 'self'" } });
  vi.stubGlobal("caches", { default: {
    match: async (key: string) => kept.get(key)?.clone(),
    put: async (key: string, res: Response) => { kept.set(key, res); },
  } });
  vi.stubGlobal("fetch", async (input: string | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    asked.push({ url: request.url, cookie: request.headers.get("cookie") });
    return origin();
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("pages from the edge", () => {
  it("answers every console route with the one kept page and the server's own headers", async () => {
    await get("https://console.example.com/u/ann/tasks", { cookie: "pa_session=secret" });
    await settle();
    const res = await get("https://console.example.com/login?next=1");
    expect([await res.text(), res.headers.get("x-aio-cache"), res.headers.get("cache-control")]).toEqual(["build 1", "hit", "no-cache"]);
    expect(res.headers.get("content-security-policy")).toBe("default-src 'self'");
    // The kept page was asked for without the visitor's cookies or address.
    expect(asked).toEqual([{ url: "https://console.example.com/", cookie: null }]);
  });

  it("gives whoever asks for the deployed page exactly that, and the next visitor too", async () => {
    await get("https://console.example.com/"); await settle();
    origin = () => new Response("build 2", { headers: { "content-type": "text/html" } });
    for (const value of ["no-cache", "max-age=0"]) expect(await (await get("https://console.example.com/", { "cache-control": value })).text()).toBe("build 2");
    await settle();
    expect(await (await get("https://console.example.com/u/bob")).text()).toBe("build 2");
  });

  it("shows an old copy at once and fetches the new one behind it, and keeps it while the server is away", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await get("https://console.example.com/"); await settle();
    vi.setSystemTime(Date.now() + 120_000);
    origin = () => new Response("down", { status: 502, headers: { "content-type": "text/html" } });
    expect(await (await get("https://console.example.com/")).text()).toBe("build 1"); await settle();
    origin = () => new Response("build 2", { headers: { "content-type": "text/html" } });
    expect(await (await get("https://console.example.com/")).text()).toBe("build 1"); await settle();
    expect(await (await get("https://console.example.com/")).text()).toBe("build 2");
  });

  it("never keeps an error, a redirect, a cookie or something that is not a page", async () => {
    for (const res of [new Response("no", { status: 404, headers: { "content-type": "text/html" } }), new Response(null, { status: 302 }), new Response("x", { headers: { "content-type": "text/html", "set-cookie": "a=1" } }), new Response("{}", { headers: { "content-type": "application/json" } })]) {
      origin = () => res.clone();
      expect((await get("https://example.com/use-cases/none")).status).toBe(res.status);
    }
    await get("https://console.example.com/", {}, "POST");
    await settle();
    expect(kept.size).toBe(0);
  });

  it("keeps the website by language, as the website itself chooses it", () => {
    const page = (path: string, accept: string | null = null) => pageOf(new URL(path, "https://example.com"), accept, env);
    expect(page("/", "zh-Hant-HK,zh;q=0.9")).toBe("https://example.com/?lang=zh-TW");
    expect(page("/?utm_source=x&lang=ja", "en")).toBe("https://example.com/?lang=ja");
    expect(page("/docs/faq.md")).toBeNull();
    expect(pageOf(new URL("https://ann.example.com/"), null, env)).toBeNull();
    expect([["fr,es-MX;q=0.8,en;q=0.9"], ["zh"], ["zho"], [""], ["en;q=0,ja"], ["fr"]].map(([a]) => language(null, a!))).toEqual(["en", "zh-CN", "en", "en", "ja", "en"]);
  });
});
