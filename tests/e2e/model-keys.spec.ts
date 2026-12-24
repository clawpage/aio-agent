import { test, expect } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { mockConsole, openSettingsEntry } from "./mock-api";

const evidence = "/Users/mengxiao/workspace/.scratch/artifacts/byok";
const gpt = [{ id: "gpt-6.3-astra", name: "GPT-6.3 Astra", efforts: ["low", "medium", "high", "xhigh"] }, { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", efforts: ["low", "medium", "high", "xhigh"] }];

test("a member saves its own key, runs tasks on it, and goes back to the platform", async ({ page }, info) => {
  const mobile = info.project.name.startsWith("mobile");
  const state = { choice: null as unknown, keys: { openai: null as unknown, anthropic: null } };
  const sent: Array<[string, string, unknown]> = [];
  let refuse = true;
  await mockConsole(page, { conversations: [] });
  await page.route("**/api/auth/session", (r) => r.fulfill({ json: { authenticated: true, username: "member", role: "member" } }));
  await page.route("**/api/account/quota", (r) => r.fulfill({ json: state.choice ? { limited: false, ownKey: true } : { limited: true, percent: 3, resetsAt: Date.now() + 3600_000 } }));
  await page.route("**/api/main*", (r) => r.fulfill({ json: { mode: "tasks", version: "v0", tasks: [], nextBefore: null } }));
  await page.route("**/api/model-keys**", async (r) => {
    const req = r.request(), route = new URL(req.url()).pathname.split("/").at(-1)!;
    if (req.method() !== "GET") sent.push([req.method(), route, req.postDataJSON()]);
    if (req.method() === "PUT" && route === "openai") {
      if (refuse) { refuse = false; await r.fulfill({ status: 400, json: { error: "key_rejected", message: "服务商拒绝了这个 key" } }); return; }
      state.keys.openai = { hint: "6789", updatedAt: 1, models: gpt };
    } else if (route === "choice") {
      const body = req.postDataJSON() as { provider: string | null };
      state.choice = body.provider ? body : null;
    } else if (req.method() === "DELETE") { state.keys.openai = null; state.choice = null; }
    await r.fulfill({ json: state });
  });
  const open = async () => {
    await page.goto("/");
    if (mobile) await page.getByRole("button", { name: "打开导航" }).click();
    await page.locator(".sidebar-foot button", { hasText: "配置" }).click();
  };
  await open();
  await openSettingsEntry(page, "模型与 API key");
  const source = page.getByLabel("模型来源");
  await expect(source).toHaveValue("");
  await expect(source.locator("option[value=openai]")).toHaveAttribute("disabled", "");

  const key = page.getByRole("textbox", { name: "OpenAI API key" });
  await key.fill("sk-proj-0123456789abcdef6789");
  await page.getByRole("button", { name: "保存 key" }).first().click();
  // A refused key stays in the field to be corrected.
  await expect(page.getByRole("alert")).toContainText("服务商拒绝了这个 key");
  await expect(key).toHaveValue(/6789$/);
  await page.getByRole("button", { name: "保存 key" }).first().click();
  await expect(page.locator(".banner.ok")).toContainText("key 已验证并保存");
  await expect(key).toHaveValue("");
  await expect(page.getByText("已保存，尾号 6789")).toBeVisible();

  await source.selectOption("openai");
  await expect(page.getByLabel("模型", { exact: true })).toHaveValue("gpt-6.2-sol");
  await page.getByLabel("思考强度", { exact: true }).selectOption("xhigh");
  await mkdir(evidence, { recursive: true });
  for (const width of mobile ? [390, 360] : [1440]) {
    await page.setViewportSize({ width, height: mobile ? 844 : 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `${evidence}/${info.project.name}-${width}.png`, fullPage: true });
    await page.getByRole("button", { name: "保存", exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${evidence}/${info.project.name}-${width}-end.png` });
  }
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.locator(".banner.ok")).toContainText("之后的任务会按此运行");
  expect(sent.at(-1)).toEqual(["PUT", "choice", { provider: "openai", model: "gpt-6.2-sol", effort: "xhigh" }]);
  await expect(page.getByRole("button", { name: "保存", exact: true })).toBeDisabled();

  page.once("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: "移除 OpenAI API key" }).click();
  await expect(source).toHaveValue("");
  expect(sent.at(-1)).toEqual(["DELETE", "openai", null]);

  // The usage card says when the platform's allowance is not what tasks use.
  state.choice = { provider: "openai", model: "gpt-6.2-sol", effort: null };
  await open();
  await expect(page.getByRole("region", { name: "今日用量" })).toContainText("不占用平台额度");
});
