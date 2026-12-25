import { test, expect, type Page } from "@playwright/test";
import { mockConsole } from "./mock-api";

// Opening and using the console far from the server, on a line that loses requests: the main session kept on
// the device shows at once (src/ui/src/savedFeed.ts), only the console's language is downloaded, and what a
// poor line loses is asked again.
const task = (i: number) => ({ id: `task-${i}`, revision: 1, title: `任务 ${i}`, text: `第 ${i} 件事`, conversationId: `child-${i}`, status: "completed", result: `第 ${i} 件办完了。`, error: null, attachments: [], relatedTaskId: null, dependencies: [], approvals: 0, createdAt: 1000 + i * 1000, completedAt: 1500 + i * 1000 });
const said = (page: Page, i: number) => page.locator(".msg.user", { hasText: `第 ${i} 件事` });

async function opened(page: Page, baseURL: string) {
  await mockConsole(page, { conversations: [] });
  await page.context().addCookies([{ name: "pa_csrf", value: "x", url: baseURL }]);
  const server = { user: "owner" as string | null, version: "v1", tasks: [task(1), task(2)], down: false, asked: [] as (string | null)[] };
  await page.route((url) => url.pathname === "/api/auth/session", (r) => (server.down ? r.abort("connectionreset") : r.fulfill({ json: { authenticated: !!server.user, username: server.user, role: server.user === "owner" ? "owner" : "member" } })));
  await page.route("**/api/main*", (r) => {
    if (server.down) return r.abort("connectionreset");
    const v = new URL(r.request().url()).searchParams.get("v");
    // Not the app's one check that the service has a main session.
    if (!r.request().url().includes("limit=1")) server.asked.push(v);
    return r.fulfill({ json: v === server.version ? { mode: "tasks", unchanged: true, version: v } : { mode: "tasks", version: server.version, tasks: server.tasks, nextBefore: null } });
  });
  await page.goto("/");
  await expect(said(page, 2)).toBeVisible();
  await expect.poll(() => page.evaluate(() => localStorage.getItem("aio.savedFeed.version")), { timeout: 10_000 }).toBe("v1");
  return server;
}

test("reopening shows the kept main session before the server answers, and an unchanged one is not downloaded again", async ({ page, baseURL }) => {
  const server = await opened(page, baseURL!);
  let release!: () => void;
  const answers = new Promise<void>((r) => { release = r; });
  await page.route("**/api/**", async (r) => { await answers; await r.fallback(); });
  server.asked.length = 0;
  await page.reload();
  await expect(said(page, 2)).toBeVisible();
  await expect(page.locator(".boot-cover")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "消息", exact: true })).toBeVisible();
  expect(server.asked).toEqual([]);
  release();
  await expect.poll(() => server.asked.length).toBeGreaterThan(1);
  expect(server.asked.every((v) => v === "v1")).toBe(true);
});

test("what changed since replaces the kept main session, archived tasks included", async ({ page, baseURL }) => {
  const server = await opened(page, baseURL!);
  server.version = "v2";
  server.tasks = [task(2), task(3)];
  await page.reload();
  await expect(said(page, 3)).toBeVisible();
  await expect(said(page, 1)).toHaveCount(0);
});

test("a server that does not answer leaves the kept main session on screen, says so, and catches up by itself", async ({ page, baseURL }, info) => {
  const server = await opened(page, baseURL!);
  server.down = true;
  await page.reload();
  await expect(page.getByText("网络不稳定，先显示上次的内容，连上后自动更新。")).toBeVisible();
  await expect(said(page, 2)).toBeVisible();
  await page.screenshot({ path: info.outputPath("behind.png") });
  server.version = "v2";
  server.tasks = [task(2), task(3)];
  server.down = false;
  await expect(said(page, 3)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("网络不稳定，先显示上次的内容，连上后自动更新。")).toHaveCount(0);
});

test("a session that ended, or another account's, drops the kept main session", async ({ page, baseURL }) => {
  const server = await opened(page, baseURL!);
  server.user = "cr";
  server.version = "v9";
  server.tasks = [task(7)];
  await page.goto("/");
  await expect(said(page, 7)).toBeVisible();
  await expect(said(page, 2)).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("aio.savedFeed") ?? "null")?.username), { timeout: 10_000 }).toBe("cr");
  server.user = null;
  await page.goto("/");
  await expect(page.getByLabel("密码", { exact: true })).toBeVisible();
  await expect(page.locator(".msg.user")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("aio.savedFeed"))).toBeNull();
});

test("a message lost on the way is sent again under the same id, with nothing to do for the person", async ({ page, baseURL }) => {
  await opened(page, baseURL!);
  const ids: string[] = [];
  await page.route("**/api/tasks", (r) => {
    if (r.request().method() !== "POST") return r.fallback();
    const body = r.request().postDataJSON();
    ids.push(body.clientMessageId);
    if (ids.length === 1) return r.abort("connectionreset");
    return r.fulfill({ status: 202, json: { task: { ...task(5), text: body.text, clientMessageId: body.clientMessageId, status: "planning", result: null, completedAt: null, createdAt: Date.now() }, duplicate: false } });
  });
  const composer = page.getByRole("textbox", { name: "消息", exact: true });
  await composer.fill("帮我查一下天气");
  await page.getByRole("button", { name: "发送" }).click();
  await expect.poll(() => ids.length).toBe(2);
  expect(ids[0]).toBe(ids[1]);
  await expect(page.locator(".msg.user", { hasText: "帮我查一下天气" })).toHaveCount(1);
  await expect(page.locator('[data-outgoing="failed"]')).toHaveCount(0);
});

test("only the console's own language is downloaded, beside the app's script", async ({ page }) => {
  await mockConsole(page, { conversations: [] });
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", version: "v1", tasks: [], nextBefore: null } }));
  const files: string[] = [];
  page.on("request", (r) => files.push(new URL(r.url()).pathname));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "主会话", exact: true })).toBeVisible();
  const named = await page.evaluate(() => document.querySelector<HTMLMetaElement>('meta[name="aio-languages"]')!.content.split(" "));
  const languages = named.filter((_, i) => i % 2), zh = named[named.indexOf("zh-CN") + 1]!;
  expect(languages).toHaveLength(5);
  expect([...new Set(files.filter((f) => languages.includes(f)))]).toEqual([zh]);
});

test("another page whose code was lost on the way arrives without reloading the console", async ({ page }) => {
  await mockConsole(page, { conversations: [] });
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", version: "v1", tasks: [], nextBefore: null } }));
  let lost = 0;
  await page.route("**/assets/pages-*", (r) => (++lost === 1 ? r.abort("connectionreset") : r.continue()));
  await page.goto("/");
  const composer = page.getByRole("textbox", { name: "消息", exact: true });
  await composer.fill("还没发的草稿");
  await expect.poll(() => lost, { timeout: 10_000 }).toBeGreaterThan(1);
  await expect(composer).toHaveValue("还没发的草稿");
});
