import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

/** The installer's own download functions (phone/install.sh), against a server that keeps breaking. */
const script = fs.readFileSync(path.resolve(import.meta.dirname, "../../src/ui/tauri/src-tauri/phone/install.sh"), "utf8");
const functions = script.slice(script.indexOf("progress() {"), script.indexOf('NODE_DIR="node-'));
const body = crypto.randomBytes(300_000);
const sha = crypto.createHash("sha256").update(body).digest("hex");
let dir: string;
let server: http.Server;
let base: string;
let starts: string[];

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "aio install-"));
  starts = [];
  server = http.createServer((req, res) => {
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
    starts.push(`${req.url} ${from}`);
    if (req.url === "/gone") { res.writeHead(404).end(); return; }
    res.writeHead(from ? 206 : 200, { "content-length": body.length - from, ...(from ? { "content-range": `bytes ${from}-${body.length - 1}/${body.length}` } : {}) });
    // 100 KB, then the line drops.
    res.write(body.subarray(from, from + 100_000), () => { if (from + 100_000 >= body.length) res.end(); else setImmediate(() => res.destroy()); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const fetchFile = (sum: string, ...urls: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
  const quoted = urls.map((u) => `"${base}${u}"`).join(" ");
  const proc = spawn("/bin/sh", ["-c", `set -eu\nDIR="$1"; PART=bridge; cd "$DIR"\n${functions}\nfetch Thing thing ${body.length} ${sum} ${quoted}`, "sh", dir]);
  let out = "";
  proc.stdout.on("data", (d) => { out += d; });
  proc.on("close", (code) => resolve({ code, out }));
});

// `stat -f %z` is macOS's, where the installer runs.
it.runIf(process.platform === "darwin")("goes on from where a broken download stopped, from the other address too", async () => {
  const { code, out } = await fetchFile(sha, "/a", "/gone");
  expect(code).toBe(0);
  expect(fs.readFileSync(path.join(dir, "thing")).equals(body)).toBe(true);
  expect(out).toMatch(/^step Thing \d+%$/m);
  const ranges = starts.filter((s) => s.startsWith("/a ")).map((s) => Number(s.split(" ")[1]));
  expect(ranges[0]).toBe(0);
  expect(ranges.slice(1).every((from, i) => from > ranges[i]!)).toBe(true);
  expect(starts.some((s) => s.startsWith("/gone"))).toBe(true);
}, 60_000);

it.runIf(process.platform === "darwin")("says what failed, and keeps no file that is not the pinned one", async () => {
  expect(await fetchFile(sha, "/gone")).toMatchObject({ code: 1, out: expect.stringContaining(`error download failed: ${base}/gone`) });
  expect(await fetchFile("0".repeat(64), "/a")).toMatchObject({ code: 1, out: expect.stringContaining("error checksum mismatch") });
  expect(fs.readdirSync(dir)).toEqual([]);
}, 60_000);
