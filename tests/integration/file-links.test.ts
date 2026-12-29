import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { login, startHarness, type TestHarness } from "../helpers/harness.js";

/**
 * Attachments through object storage: a stand-in bucket, and a container whose commands (the real scripts)
 * run here on a temporary workspace.
 */
let h: TestHarness;
let bucket: http.Server;
let workspace: string;
const objects = new Map<string, { body: Buffer; type: string }>();
const asked: string[] = [];
let auth: { cookie: string; csrf: string };
const pillow = spawnSync("python3", ["-I", "-c", "import PIL"]).status === 0;

beforeAll(async () => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "file-links-")));
  bucket = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    asked.push(`${req.method} ${url.pathname.split("/")[2]}`);
    if (!url.searchParams.get("X-Amz-Signature")) { res.writeHead(400).end(); return; }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
      const kept = objects.get(url.pathname);
      if (req.method === "PUT") { objects.set(url.pathname, { body: Buffer.concat(chunks), type: req.headers["content-type"] ?? "" }); res.writeHead(200).end(); }
      else if (req.method === "DELETE") { objects.delete(url.pathname); res.writeHead(204).end(); }
      else if (!kept) res.writeHead(404).end();
      else res.writeHead(200, { "content-type": url.searchParams.get("response-content-type") ?? kept.type, "content-disposition": url.searchParams.get("response-content-disposition") ?? "" }).end(req.method === "HEAD" ? undefined : kept.body);
    });
  });
  await new Promise<void>((resolve) => bucket.listen(0, "127.0.0.1", resolve));
  h = await startHarness({}, { configure: (cfg) => {
    cfg.sandbox.containerWorkspaceDir = workspace;
    cfg.objects = { endpoint: `http://127.0.0.1:${(bucket.address() as AddressInfo).port}`, bucket: "files", accessKeyId: "id", secretAccessKey: "secret" };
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
  await new Promise((resolve) => bucket.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
});

const post = (url: string, body: unknown, who = auth) => h.request(url, { method: "POST", headers: { cookie: who.cookie, "x-csrf-token": who.csrf, "content-type": "application/json" }, body: JSON.stringify(body) });
const get = (url: string) => h.request(url, { headers: { cookie: auth.cookie } });
const kept = (prefix: string) => [...objects.keys()].filter((k) => k.startsWith(`/files/${prefix}/`));

describe("upload through object storage", () => {
  it("lands in the workspace whole, and leaves nothing in the upload folder", async () => {
    const bytes = Buffer.alloc(400_000, 7);
    const begun = await (await post("/api/sandbox/uploads", { name: "报告 1.bin", mime: "", size: bytes.length })).json() as { id: string; url: string };
    expect(new URL(begun.url).searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;host");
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
      if (body) await fetch(begun.url, { method: "PUT", body });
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
    expect((await (await get(`/api/documents/image?path=${encodeURIComponent(photo)}&cdn=1&fit=1`)).json() as { url: string }).url).toContain("X-Amz-Signature");
    expect(asked).toEqual([]);
  }, 20_000);
});
