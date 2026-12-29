import { describe, expect, it } from "vitest";
import { ObjectStore } from "../../src/control/objects.js";
import { workspacePaths } from "../../src/control/documents/paths.js";

const store = new ObjectStore({ endpoint: "https://acct.r2.cloudflarestorage.com", bucket: "files", accessKeyId: "AKID", secretAccessKey: "secret" });
const now = new Date("2026-12-28T12:00:00Z");

describe("signed links", () => {
  it("name one object, one method and a time, and never carry the secret", () => {
    const url = new URL(store.sign("GET", "f/a b/1", 60, { now, query: { "response-content-type": "image/png" } }));
    expect(url.origin + url.pathname).toBe("https://acct.r2.cloudflarestorage.com/files/f/a%20b/1");
    expect(url.searchParams.get("X-Amz-Date")).toBe("20261228T120000Z");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(url.href).not.toContain("secret");
  });

  it("sign differently for every method, object, size and answer type", () => {
    const signature = (...args: Parameters<ObjectStore["sign"]>) => new URL(store.sign(...args)).searchParams.get("X-Amz-Signature");
    const all = [
      signature("GET", "a", 60, { now }), signature("PUT", "a", 60, { now }), signature("GET", "b", 60, { now }),
      signature("PUT", "a", 60, { now, headers: { "content-length": "1" } }), signature("PUT", "a", 60, { now, headers: { "content-length": "2" } }),
      signature("GET", "a", 60, { now, query: { "response-content-type": "text/html" } }),
    ];
    expect(new Set(all).size).toBe(all.length);
  });

  it("keep accounts in folders that do not tell whose they are", () => {
    expect(store.folder("owner_1")).not.toBe(store.folder("user_2"));
    expect(store.folder("owner_1")).toMatch(/^[0-9a-f]{24}$/);
  });
});

it("finds the workspace files a reply names", () => {
  const root = "/home/gem/workspace";
  const text = `![图](${root}/a/%E5%9B%BE%201.png) [报告](${root}/b/r.pdf "x")\n{"image":"${root}/c.webp"} ${root}/a/../../../etc/passwd.txt [dir](${root}/d)`;
  expect(workspacePaths(text, root)).toEqual([`${root}/a/图 1.png`, `${root}/b/r.pdf`, `${root}/c.webp`]);
});
