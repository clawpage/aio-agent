import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../../deploy/files-worker/worker.mjs";
import { ObjectStore } from "../../src/control/objects.js";
import { login, startHarness, type TestHarness } from "../helpers/harness.js";

/**
 * Attachments through object storage: a stand-in bucket, and a container whose commands (the real scripts)
 * run here on a temporary workspace.
 */
let h: TestHarness;
let bucket: http.Server;
let workspace: string;
const objects = new Map<string, { body: Buffer; type: string }>();
const cached = new Map<string, Response>();
const waiting: Promise<unknown>[] = [];
/** The Worker's bindings: R2 and Cloudflare's cache, as far as the Worker uses them. */
const env = {
  SIGNING_KEY: "signing-key",
  ALLOWED_ORIGINS: "https://console.example.com",
  BUCKET: {
    put: async (key: string, body: ReadableStream, o: { httpMetadata: { contentType: string } }) => { objects.set(key, { body: Buffer.from(await new Response(body).arrayBuffer()), type: o.httpMetadata.contentType }); },
    delete: async (key: string) => { objects.delete(key); },
    head: async (key: string) => { const o = objects.get(key); return o ? { size: o.body.length, httpMetadata: { contentType: o.type } } : null; },
    get: async (key: string, o?: { range?: { offset: number; length: number } }) => {
      const kept = objects.get(key);
      if (!kept) return null;
      const body = o?.range ? kept.body.subarray(o.range.offset, o.range.offset + o.range.length) : kept.body;
      return { size: kept.body.length, httpMetadata: { contentType: kept.type }, body: new Response(new Uint8Array(body)).body };
    },
  },
};
const asked: string[] = [];
let auth: { cookie: string; csrf: string };
const pillow = spawnSync("python3", ["-I", "-c", "import PIL"]).status === 0;

beforeAll(async () => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-links-")));
  vi.stubGlobal("caches", { default: {
    match: async (req: Request) => (req.headers.has("range") ? undefined : cached.get(req.url)?.clone()),
    put: async (key: string, res: Response) => { cached.set(key, new Response(await res.arrayBuffer(), res)); },
  } });
  // The Worker itself, behind a plain server.
  bucket = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url!.split("/")[2]}`);
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c)).on("end", async () => {
      const body = req.method === "PUT" ? new Uint8Array(Buffer.concat(chunks)) : undefined;
      const answer = await worker.fetch(new Request(`http://files.test${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body }), env, { waitUntil: (p: Promise<unknown>) => { waiting.push(p); } });
      res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
    });
  });
  await new Promise<void>((resolve) => bucket.listen(0, "127.0.0.1", resolve));
  h = await startHarness({}, { configure: (cfg) => {
    cfg.sandbox.containerWorkspaceDir = workspace;
    cfg.objects = { url: `http://127.0.0.1:${(bucket.address() as AddressInfo).port}/aio`, signingKey: env.SIGNING_KEY };
  } });
  (h.ctx.container as unknown as { execInSandbox: unknown }).execInSandbox = async (argv: string[]) => {
    // GNU realpath and stat, on whatever runs the tests.
    if (argv[0] === "realpath") return fs.existsSync(argv[2]!) ? { code: 0, stdout: fs.realpathSync(argv[2]!), stderr: "" } : { code: 1, stdout: "", stderr: "" };
    if (argv[0] === "stat") {
      const s = fs.statSync(argv.at(-1)!, { throwIfNoEntry: false });
      return s ? { code: 0, stdout: `regular file\t${s.size}\t${s.mtimeMs}`, stderr: "" } : { code: 1, stdout: "", stderr: "" };
    }
    return await new Promise((resolve) => {
      const child = spawn(argv[0]!, argv.slice(1));
      let stdout = "", stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  };
  auth = await login(h);
});

afterAll(async () => {
  await h.shutdown();
  vi.unstubAllGlobals();
  await new Promise((resolve) => bucket.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
});

const post = (url: string, body: unknown, who = auth) => h.request(url, { method: "POST", headers: { cookie: who.cookie, "x-csrf-token": who.csrf, "content-type": "application/json" }, body: JSON.stringify(body) });
const get = (url: string) => h.request(url, { headers: { cookie: auth.cookie } });
const kept = (prefix: string) => [...objects.keys()].filter((k) => k.startsWith(`${prefix}/`));

describe("upload through object storage", () => {
  it("lands in the workspace whole, and leaves nothing in the upload folder", async () => {
    const bytes = Buffer.alloc(400_000, 7);
    const begun = await (await post("/api/sandbox/uploads", { name: "报告 1.bin", mime: "", size: bytes.length })).json() as { id: string; url: string };
    expect((await fetch(begun.url, { method: "PUT", body: bytes })).status).toBe(200);
    const res = await post(`/api/sandbox/uploads/${begun.id}`, {});
    expect(res.status).toBe(200);
    const stored = await res.json() as { path: string; kind: string; size: number };
    expect(stored).toMatchObject({ kind: "file", size: bytes.length });
    expect(stored.path.startsWith(`${workspace}/uploads/`)).toBe(true);
    expect(fs.readFileSync(stored.path).equals(bytes)).toBe(true);
    await vi.waitFor(() => expect(kept("up")).toEqual([]));
    // Done once: the link's id is spent.
    expect((await post(`/api/sandbox/uploads/${begun.id}`, {})).status).toBe(404);
  });

  it("refuses a file that never arrived or arrived short, and leaves no part of it", async () => {
    const before = fs.readdirSync(`${workspace}/uploads`);
    for (const body of [null, Buffer.alloc(10)]) {
      const begun = await (await post("/api/sandbox/uploads", { name: "a.bin", size: 500_000 })).json() as { id: string; url: string };
      // The Worker takes exactly the announced size.
      if (body) expect((await fetch(begun.url, { method: "PUT", body })).status).toBe(400);
      expect((await post(`/api/sandbox/uploads/${begun.id}`, {})).status).toBe(502);
    }
    expect(fs.readdirSync(`${workspace}/uploads`)).toEqual(before);
  }, 20_000);

  it("needs a session and keeps the size limit", async () => {
    expect((await h.request("/api/sandbox/uploads", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    expect((await post("/api/sandbox/uploads", { name: "a", size: 26 * 1024 * 1024 })).status).toBe(413);
    expect((await post("/api/sandbox/uploads/unknown", {})).status).toBe(404);
  });
});

describe("files from object storage", () => {
  it("streams a download the first time and sends the next one to the copy", async () => {
    const file = `${workspace}/表 1.xlsx`;
    fs.writeFileSync(file, Buffer.alloc(300_000, 1));
    const url = `/api/files/download?path=${encodeURIComponent(file)}`;
    expect((await get(`${url}&cdn=1`)).status).not.toBe(302);
    await vi.waitFor(async () => expect((await get(`${url}&cdn=1`)).status).toBe(302));
    const copy = await fetch((await get(`${url}&cdn=1`)).headers.get("location")!);
    expect(copy.headers.get("content-disposition")).toBe(`attachment; filename*=UTF-8''${encodeURIComponent("表 1.xlsx")}`);
    expect((await copy.arrayBuffer()).byteLength).toBe(300_000);
    // A console that does not ask for it, and a changed file, are never sent to that copy.
    expect((await get(url)).status).not.toBe(302);
    fs.writeFileSync(file, Buffer.alloc(300_001, 2));
    expect((await get(`${url}&cdn=1`)).status).not.toBe(302);
  });

  it("never links to a file outside the workspace, even through a symlink", async () => {
    fs.symlinkSync("/etc/services", `${workspace}/link.bin`);
    const before = kept("f").length;
    for (const target of ["/etc/services", `${workspace}/link.bin`]) expect((await get(`/api/files/download?cdn=1&path=${encodeURIComponent(target)}`)).status).not.toBe(302);
    expect(kept("f").length).toBe(before);
  });

  it.skipIf(!pillow)("links to a smaller picture for a message, the whole one for the preview, and nothing when unchanged", async () => {
    const photo = `${workspace}/photo.png`;
    execFileSync("python3", ["-I", "-c", "import os,sys;from PIL import Image;Image.frombytes('RGB',(1800,600),os.urandom(1800*600*3)).save(sys.argv[1])", photo]);
    const url = `/api/documents/image?path=${encodeURIComponent(photo)}&cdn=1`;
    const small = await (await get(`${url}&fit=1`)).json() as { url: string; etag: string };
    const shown = await fetch(small.url);
    expect(shown.headers.get("content-type")).toBe("image/webp");
    expect((await shown.arrayBuffer()).byteLength).toBeLessThan(fs.statSync(photo).size);
    const whole = await fetch((await (await get(url)).json() as { url: string }).url);
    expect(whole.headers.get("content-type")).toBe("image/png");
    expect((await whole.arrayBuffer()).byteLength).toBe(fs.statSync(photo).size);
    expect((await get(`${url}&fit=1&known=${encodeURIComponent(small.etag)}`)).status).toBe(304);
  }, 20_000);

  it.skipIf(!pillow)("does not put up a file that is only named like a picture", async () => {
    const fake = `${workspace}/fake.png`;
    fs.writeFileSync(fake, "<script>".repeat(40_000));
    const before = kept("f").length;
    expect((await get(`/api/documents/image?path=${encodeURIComponent(fake)}&cdn=1`)).status).not.toBe(200);
    expect(kept("f").length).toBe(before);
  });

  it.skipIf(!pillow)("has the copies of a reply's files ready before they are asked for", async () => {
    const photo = `${workspace}/ready.png`;
    execFileSync("python3", ["-I", "-c", "import os,sys;from PIL import Image;Image.frombytes('RGB',(600,600),os.urandom(600*600*3)).save(sys.argv[1])", photo]);
    const before = kept("f").length;
    await h.ctx.documents.prepareCopies([photo, `${workspace}/missing.png`]);
    expect(kept("f").length).toBe(before + 2);
    asked.length = 0;
    expect((await (await get(`/api/documents/image?path=${encodeURIComponent(photo)}&cdn=1&fit=1`)).json() as { url: string }).url).toContain("&s=");
    expect(asked).toEqual([]);
  }, 20_000);
});

describe("the Worker in front of the bucket", () => {
  const link = (...args: Parameters<ObjectStore["sign"]>) => new ObjectStore(h.ctx.cfg.objects!).sign(...args);
  const put = (key: string, body: Buffer, type: string) => objects.set(key, { body, type });

  it("opens only for an unaltered link that has not run out", async () => {
    put("f/x/1", Buffer.from("0123456789"), "image/png");
    put("f/x/2", Buffer.from("other"), "image/png");
    const url = link("GET", "f/x/1", 60, { type: "image/png" });
    expect(await (await fetch(url)).text()).toBe("0123456789");
    for (const bad of [url.replace("f/x/1", "f/x/2"), url.replace(/e=(\d+)/, (_, e) => `e=${Number(e) + 60}`), url.replace("image%2Fpng", "text%2Fhtml"), link("PUT", "f/x/1", 60, {}), link("GET", "f/x/1", -60, {})]) expect((await fetch(bad)).status, bad).toBe(403);
    expect((await fetch(url.split("?")[0]!)).status).toBe(400);
    for (const method of ["PUT", "DELETE"]) expect((await fetch(url, { method, body: method === "PUT" ? "x" : undefined })).status).toBe(403);
    expect(objects.get("f/x/1")!.body.toString()).toBe("0123456789");
  });

  it("keeps what it read near the visitor, still behind the link, and not uploads", async () => {
    put("f/x/3", Buffer.from("cached"), "image/png");
    put("up/x/3", Buffer.from("upload"), "image/png");
    expect((await fetch(link("GET", "f/x/3", 60))).headers.get("x-aio-cache")).toBe("miss");
    const before = cached.size;
    await fetch(link("GET", "up/x/3", 60));
    await Promise.all(waiting);
    expect(cached.size).toBe(before);
    objects.delete("f/x/3");
    const again = await fetch(link("GET", "f/x/3", 60));
    expect(again.headers.get("x-aio-cache")).toBe("hit");
    expect(await again.text()).toBe("cached");
    expect([...cached.keys()].some((k) => k.includes("f/x/3"))).toBe(false);
    expect((await fetch(link("GET", "f/x/3", -60))).status).toBe(403);
  });

  it("answers byte ranges for players", async () => {
    put("f/x/4", Buffer.from("0123456789"), "video/mp4");
    for (const [range, text, content] of [["bytes=2-4", "234", "bytes 2-4/10"], ["bytes=7-", "789", "bytes 7-9/10"], ["bytes=-2", "89", "bytes 8-9/10"]]) {
      const res = await fetch(link("GET", "f/x/4", 60), { headers: { range: range! } });
      expect([res.status, await res.text(), res.headers.get("content-range")]).toEqual([206, text, content]);
    }
    expect((await fetch(link("GET", "f/x/4", 60), { headers: { range: "bytes=20-" } })).status).toBe(416);
  });

  it("shows pictures and media only; a page is saved, never run, and other sites cannot read", async () => {
    put("f/x/5", Buffer.from("<script>1</script>"), "text/html");
    for (const type of [undefined, "text/html", "image/svg+xml"]) {
      const res = await fetch(link("GET", "f/x/5", 60, { type }), { headers: { origin: "https://evil.example" } });
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toBe("attachment");
      expect(res.headers.get("content-security-policy")).toContain("sandbox");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect((await fetch(link("GET", "f/x/5", 60), { headers: { origin: env.ALLOWED_ORIGINS } })).headers.get("access-control-allow-origin")).toBe(env.ALLOWED_ORIGINS);
  });
});
