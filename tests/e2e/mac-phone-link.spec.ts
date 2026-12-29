import { expect, test, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { mockConsole } from "./mock-api";
import { openWorkspace } from "./open-workspace";

const evidence = "var/.playwright-artifacts/mac-phone-link";

type Link = { id: string; name: string; createdAt: number; lastSeenAt: number | null; online: boolean; uses?: string[] };

/** Open the workspace's Phone app; `/api/phone` answers `available`. */
async function openPhoneApp(page: Page, mobile: boolean, available = false) {
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", tasks: [], nextBefore: null } }));
  await page.route("**/api/workspace/ticket", (r) => r.fulfill({ json: { ticket: "t", origin: "http://127.0.0.1:4289", url: "http://127.0.0.1:4289/", expiresAt: Date.now() + 60000 } }));
  await page.route("http://127.0.0.1:4289/**", (r) => r.fulfill({ contentType: "text/html", body: "<html><body>sandbox</body></html>" }));
  await page.route("**/api/phone", (r) => r.fulfill({ json: available ? { available: true, reachable: true, device: { serial: "S", name: "Pixel", android: "16" } } : { available: false, device: null } }));
  await page.goto("/");
  await openWorkspace(page);
  await page.getByRole("tablist", { name: "应用" }).getByRole("tab", { name: "手机" }).click();
}

/** The control plane's /api/device-links, kept in memory. */
async function mockLinks(page: Page, links: Link[]) {
  const calls: string[] = [];
  await page.route("**/api/device-links**", async (route) => {
    const req = route.request();
    calls.push(`${req.method()} ${new URL(req.url()).pathname}`);
    if (req.method() === "POST") {
      const link = { id: "dlink_new", name: (req.postDataJSON() as { name: string }).name, createdAt: Date.now(), lastSeenAt: null, online: false };
      links.unshift(link);
      return route.fulfill({ json: { link, token: `dl_${"t".repeat(43)}` } });
    }
    if (req.method() === "DELETE") {
      const id = new URL(req.url()).pathname.split("/").pop();
      links.splice(links.findIndex((l) => l.id === id), 1);
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { links } });
  });
  return calls;
}

test("in a browser the Phone app lists the account's Macs but cannot link itself", async ({ page }, info) => {
  await mockConsole(page, { conversations: [] });
  const calls = await mockLinks(page, [{ id: "dlink_1", name: "Office iMac", createdAt: Date.UTC(2026, 9, 1), lastSeenAt: Date.UTC(2026, 9, 2), online: false }]);
  await openPhoneApp(page, info.project.name.startsWith("mobile"));
  const card = page.getByRole("region", { name: "Mac 上的手机和浏览器" });
  await expect(card).toContainText("在 Mac 上安装一站 App");
  await expect(card).toContainText("Office iMac");
  await expect(card.getByRole("button", { name: "连接这台 Mac", exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "移除" }).click();
  await expect(card).toContainText("还没有连接过 Mac。");
  expect(calls).toContain("DELETE /api/device-links/dlink_1");
});

test("inside the Mac app, signing in links this Mac by itself: the token goes to the app, its state shows; once removed it waits for the button", async ({ page }, info) => {
  // The app's message handler: records what the console asks, answers with its state.
  await page.addInitScript(() => {
    const sent: unknown[] = [];
    (window as unknown as { __sent: unknown[] }).__sent = sent;
    // Like the app, it answers with the link it holds.
    let held: string | undefined;
    const emit = (detail: { state: string; linkId?: string; name: string; detail?: string }) => { held = detail.linkId; window.dispatchEvent(new CustomEvent("aio-device-link", { detail })); };
    (window as unknown as { webkit: unknown }).webkit = { messageHandlers: { aioDeviceLink: { postMessage(raw: string) {
      const message = JSON.parse(raw) as { type: string; linkId?: string };
      sent.push(message);
      if (message.type === "status") setTimeout(() => emit({ state: held ? "online" : "off", linkId: held, name: "Mengxiao's MacBook Pro" }));
      if (message.type === "link") {
        setTimeout(() => emit({ state: "preparing", linkId: message.linkId, name: "Mengxiao's MacBook Pro", detail: "Node.js" }));
        setTimeout(() => emit({ state: "online", linkId: message.linkId, name: "Mengxiao's MacBook Pro" }), 300);
      }
      if (message.type === "unlink") setTimeout(() => emit({ state: "off", name: "Mengxiao's MacBook Pro" }));
    } } } };
  });
  await mockConsole(page, { conversations: [] });
  const calls = await mockLinks(page, []);
  await openPhoneApp(page, info.project.name.startsWith("mobile"));
  const card = page.getByRole("region", { name: "Mac 上的手机和浏览器" });
  await expect(card).toContainText("把用数据线接在这台 Mac 上的 Android 手机，以及这台 Mac 上的 Chrome，交给 AI 操作");
  await expect(card).toContainText("Mengxiao's MacBook Pro （这台 Mac）");
  await expect(card.getByRole("status")).toContainText("在线");
  await expect(card).toContainText("打开 USB 调试");
  // The AI's own Chrome needs nothing turned on: no remote-debugging switch, no Allow prompt.
  await expect(card).toContainText("一个专给它的 Chrome");
  await expect(card).not.toContainText("chrome://inspect");
  await expect(card.getByRole("button", { name: "连接这台 Mac", exact: true })).toHaveCount(0);
  expect(calls).toContain("POST /api/device-links");
  // The terminal has its own app (Mac 终端); Phone does not carry its switch.
  await expect(card.getByRole("checkbox")).toHaveCount(0);
  const sent = await page.evaluate(() => (window as unknown as { __sent: Array<{ type: string; token?: string; linkId?: string }> }).__sent);
  expect(sent).toContainEqual({ type: "link", token: `dl_${"t".repeat(43)}`, linkId: "dlink_new" });
  await mkdir(evidence, { recursive: true });
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${evidence}/${info.project.name}-linked.png`, fullPage: false });
  await expect(page.locator("body")).not.toHaveCSS("overflow-x", "scroll");

  await card.getByRole("button", { name: "移除" }).click();
  await expect(card.getByRole("button", { name: "连接这台 Mac", exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __sent: Array<{ type: string }> }).__sent.at(-1))).toEqual({ type: "unlink" });
  // Opening the console again does not link it back; the button does.
  await page.reload();
  await openWorkspace(page);
  await page.getByRole("tablist", { name: "应用" }).getByRole("tab", { name: "手机" }).click();
  await expect(card.getByRole("button", { name: "连接这台 Mac", exact: true })).toBeVisible();
  expect(calls.filter((c) => c.startsWith("POST"))).toHaveLength(1);
  await card.getByRole("button", { name: "连接这台 Mac", exact: true }).click();
  await expect(card.getByRole("status")).toContainText("在线");
});

test("with a phone the Phone app shows its screen, and the Macs one tap away", async ({ page }, info) => {
  await mockConsole(page, { conversations: [] });
  await mockLinks(page, [{ id: "dlink_1", name: "Home Mac", createdAt: Date.UTC(2026, 9, 1), lastSeenAt: Date.now(), online: true }]);
  await openPhoneApp(page, info.project.name.startsWith("mobile"), true);
  await expect(page.locator(".phone-app .phone")).toBeVisible();
  await page.getByRole("button", { name: "Mac 上的手机" }).click();
  const card = page.getByRole("region", { name: "Mac 上的手机和浏览器" });
  await expect(card).toContainText("Home Mac");
  await page.getByRole("button", { name: "← 返回手机画面" }).click();
  await expect(page.locator(".phone-app .phone")).toBeVisible();
});

/** The Mac app holding a link in `state`; the page's analytics reports are collected. */
async function macApp(page: Page, native: { state: string; detail?: string }) {
  await page.addInitScript((report) => {
    (window as unknown as { webkit: unknown }).webkit = { messageHandlers: { aioDeviceLink: { postMessage(raw: string) {
      if ((JSON.parse(raw) as { type: string }).type === "status") setTimeout(() => window.dispatchEvent(new CustomEvent("aio-device-link", { detail: { linkId: "dlink_1", name: "MacBook Air", ...report } })));
    } } } };
  }, native);
}
const openSettings = async (page: Page) => {
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", tasks: [], nextBefore: null } }));
  await page.goto("/settings");
  return page.getByRole("button", { name: "Mac", exact: true });
};

test("inside the Mac app, settings say why this Mac is not an environment yet, and report the step", async ({ page }, info) => {
  await macApp(page, { state: "error", detail: "download failed: https://nodejs.org/dist/node.tar.gz" });
  await mockConsole(page, { conversations: [] });
  await mockLinks(page, [{ id: "dlink_1", name: "MacBook Air", createdAt: Date.now(), lastSeenAt: null, online: false }]);
  const events: Array<{ name: string; props?: unknown }> = [];
  page.on("request", (r) => { if (r.method() === "POST" && r.postData()?.includes("mac_link")) events.push(r.postDataJSON()); });
  const entry = await openSettings(page);
  await expect(entry).toContainText("这台 Mac：出错 · download failed: https://nodejs.org");
  await expect.poll(() => events).toEqual([expect.objectContaining({ props: { state: "error", step: "download nodejs.org" } })]);
  await mkdir(evidence, { recursive: true });
  await page.screenshot({ path: `${evidence}/${info.project.name}-entry-error.png` });
  await entry.click();
  await expect(page.getByRole("region", { name: "Mac 上的手机和浏览器" })).toContainText("App 会自动重试");
  await page.screenshot({ path: `${evidence}/${info.project.name}-page-error.png` });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test("a Mac that is an environment says what the AI can do on it", async ({ page }, info) => {
  await macApp(page, { state: "online" });
  await mockConsole(page, { conversations: [] });
  await mockLinks(page, [
    { id: "dlink_1", name: "MacBook Air", createdAt: Date.now(), lastSeenAt: Date.now(), online: true, uses: ["browser", "shell"] },
    { id: "dlink_2", name: "Mac mini", createdAt: Date.now(), lastSeenAt: Date.now(), online: true, uses: [] },
  ]);
  const entry = await openSettings(page);
  await expect(entry).toContainText("这台 Mac：AI 可以使用它：浏览器、终端");
  await entry.click();
  const card = page.getByRole("region", { name: "Mac 上的手机和浏览器" });
  await expect(card.getByRole("listitem").nth(0)).toContainText("AI 可以使用它：浏览器、终端");
  await expect(card.getByRole("listitem").nth(1)).toContainText("AI 还用不了它");
  await page.screenshot({ path: `${evidence}/${info.project.name}-page-online.png` });
});

test("in a browser, settings carry no Mac for an account that linked none", async ({ page }, info) => {
  await mockConsole(page, { conversations: [] });
  await page.goto("/");
  if (info.project.name.startsWith("mobile")) await page.locator(".bottom-nav button", { hasText: "配置" }).click();
  else await page.locator(".sidebar-foot button", { hasText: "配置" }).click();
  await expect(page.getByRole("heading", { name: "配置" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mac", exact: true })).toHaveCount(0);
});
