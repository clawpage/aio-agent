import { test, expect, type Page } from "@playwright/test";
import { mockConsole } from "./mock-api";

const STORE = "https://bucket.example.com";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000020000000108020000007b40e8dd0000000f49444154789c63f8cfc0c0b0200000079101f0e7755c1d0000000049454e44ae426082", "hex");
const SHOWN = "/home/gem/workspace/images/a.png";
const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, PUT", "access-control-allow-headers": "content-type" };

async function open(page: Page, reachable: boolean) {
  await mockConsole(page, { conversations: [] });
  const calls: string[] = [], through: string[] = [];
  const begun: string[] = [];
  const task = { id: "t1", revision: 1, title: "看图", text: "看看", conversationId: "c1", status: "completed", result: `![图](${SHOWN})`, error: null, attachments: [], relatedTaskId: null, dependencies: [], approvals: 0, createdAt: 1000, completedAt: 2000 };
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", version: "v1", tasks: [task], nextBefore: null } }));
  await page.route("**/api/documents/image*", (r) => {
    const cdn = new URL(r.request().url()).searchParams.get("cdn") === "1";
    calls.push(cdn ? "link" : "bytes");
    return cdn ? r.fulfill({ json: { url: `${STORE}/f/a?sig=1`, etag: '"v1"' } }) : r.fulfill({ contentType: "image/png", headers: { etag: '"v1"' }, body: PNG });
  });
  await page.route(`${STORE}/**`, async (r) => {
    if (!reachable) return r.abort("connectionfailed");
    if (r.request().method() === "OPTIONS") return r.fulfill({ status: 204, headers: cors });
    calls.push(`store ${r.request().method()}`);
    // The first file is the slowest to arrive.
    if (r.request().url().includes("/up/0")) await new Promise((resolve) => setTimeout(resolve, 1_000));
    return r.fulfill({ status: 200, headers: cors, contentType: "image/png", body: r.request().method() === "GET" ? PNG : "" });
  });
  await page.route("**/api/sandbox/uploads", (r) => {
    const { name } = r.request().postDataJSON() as { name: string };
    begun.push(name);
    return r.fulfill({ json: { id: String(begun.length - 1), url: `${STORE}/up/${begun.length - 1}?sig=1` } });
  });
  await page.route("**/api/sandbox/uploads/*", (r) => {
    const name = begun[Number(new URL(r.request().url()).pathname.split("/").pop())]!;
    return r.fulfill({ json: { path: `/home/gem/workspace/uploads/${name}`, name, kind: "file", size: 300_000 } });
  });
  await page.route("**/api/sandbox/upload", (r) => {
    const { name } = r.request().postDataJSON() as { name: string };
    through.push(name);
    return r.fulfill({ json: { path: `/home/gem/workspace/uploads/${name}`, name, kind: "file", size: 300_000 } });
  });
  await page.goto("/");
  const drawn = () => page.locator(`img[data-sandbox-image="${SHOWN}"]`).first().evaluate((el) => (el as HTMLImageElement).naturalWidth).catch(() => 0);
  await expect.poll(drawn, { timeout: 60_000 }).toBe(2);
  return { calls, through, begun };
}

const files = ["one.pdf", "two.pdf", "three.pdf", "four.pdf"].map((name) => ({ name, mimeType: "application/pdf", buffer: Buffer.alloc(300_000, 1) }));
const small = { name: "small.pdf", mimeType: "application/pdf", buffer: Buffer.from("x") };

test("pictures and large attachments use signed links, and join the tray in the order picked", async ({ page }) => {
  const { calls, through, begun } = await open(page, true);
  expect(calls).toEqual(["link", "store GET"]);
  await page.locator('input[type="file"]').first().setInputFiles([...files, small]);
  await expect(page.locator(".tray-item:not(.uploading) .tray-name")).toHaveText([...files.map((f) => f.name), small.name]);
  expect([...begun].sort()).toEqual(files.map((f) => f.name).sort());
  // A small file is not worth the extra trips.
  expect(through).toEqual([small.name]);
});

test("where the store cannot be reached, everything still goes the ordinary way", async ({ page }) => {
  const { calls, through } = await open(page, false);
  expect(calls).toEqual(["link", "bytes"]);
  await page.locator('input[type="file"]').first().setInputFiles(files.slice(0, 2));
  await expect(page.locator(".tray-item:not(.uploading) .tray-name")).toHaveText(["one.pdf", "two.pdf"]);
  expect(through.sort()).toEqual(["one.pdf", "two.pdf"]);
});
