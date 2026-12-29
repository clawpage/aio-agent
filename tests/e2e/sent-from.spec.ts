import { expect, test, type Page } from "@playwright/test";
import { mockConsole } from "./mock-api";

/** Sends a message and returns what the console told the server about where it was sent from. */
async function sentWith(page: Page) {
  await mockConsole(page, { conversations: [] });
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", version: "v0", tasks: [], nextBefore: null } }));
  await page.route("**/api/device-links**", (r) => r.fulfill({ json: { links: [{ id: "dlink_mine", name: "Mac", createdAt: 1, lastSeenAt: 1, online: true }] } }));
  await page.route("**/api/tasks", (r) => r.fulfill({ status: 503, json: { message: "重试" } }));
  await page.goto("/");
  const asked = page.waitForRequest((r) => r.url().endsWith("/api/tasks") && r.method() === "POST");
  await page.getByRole("textbox", { name: "消息", exact: true }).fill("我当前在用哪台设备");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const request = await asked;
  return { platform: await request.headerValue("x-client-platform"), device: request.postDataJSON().device, timeZone: request.postDataJSON().timeZone };
}
const state = { linked: true, linkId: "dlink_mine", state: "online", name: "Phone", abilities: {} };

test("a message from the iPhone app names this iPhone", async ({ page }) => {
  await page.addInitScript((s) => { (window as any).webkit = { messageHandlers: { aioDeviceBrowser: { postMessage() {} }, aioDeviceTools: { postMessage: async () => JSON.stringify(s) } } }; }, state);
  expect((await sentWith(page)).device).toBe("dlink_mine");
});

test("a message from the Android app names this phone", async ({ page }) => {
  await page.addInitScript((s) => {
    const heard: Array<(e: { data: string }) => void> = [];
    (window as any).aioDeviceTools = { postMessage(raw: string) { const { seq } = JSON.parse(raw); setTimeout(() => heard.forEach((l) => l({ data: JSON.stringify({ ...s, seq }) }))); }, addEventListener(_: string, l: (e: { data: string }) => void) { heard.push(l); } };
  }, state);
  expect((await sentWith(page)).device).toBe("dlink_mine");
});

test("a message from the Mac app names this Mac", async ({ page }) => {
  await page.addInitScript(() => {
    (window as any).webkit = { messageHandlers: { aioDeviceLink: { postMessage(raw: string) { if (JSON.parse(raw).type === "status") setTimeout(() => window.dispatchEvent(new CustomEvent("aio-device-link", { detail: { state: "online", linkId: "dlink_mine", name: "MacBook" } }))); } } } };
  });
  expect(await sentWith(page)).toMatchObject({ platform: "mac", device: "dlink_mine" });
});

test("a message from a browser names no device", async ({ page }) => {
  expect(await sentWith(page)).toMatchObject({ platform: "web", device: undefined });
});

test.describe("on a device set to another time zone", () => {
  test.use({ timezoneId: "Asia/Tokyo" });
  test("each message carries the system time zone", async ({ page }) => {
    expect((await sentWith(page)).timeZone).toBe("Asia/Tokyo");
  });
});
