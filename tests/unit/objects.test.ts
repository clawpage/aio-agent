import { describe, expect, it } from "vitest";
import { ObjectStore } from "../../src/control/objects.js";
import { workspacePaths } from "../../src/control/documents/paths.js";

const store = new ObjectStore({ url: "https://files.example.com/aio", signingKey: "signing-key" });

describe("signed links", () => {
  it("name one object and a time, and never carry the key", () => {
    const url = new URL(store.sign("GET", "f/a/1", 60, { type: "image/png" }));
    expect(url.origin + url.pathname).toBe("https://files.example.com/aio/f/a/1");
    expect(Number(url.searchParams.get("e")) - Date.now() / 1000).toBeLessThanOrEqual(60);
    expect(url.searchParams.get("s")).toMatch(/^[0-9a-f]{64}$/);
    expect(url.href).not.toContain("signing-key");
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
