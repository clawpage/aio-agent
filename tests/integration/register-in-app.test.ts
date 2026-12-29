import { afterAll, beforeAll, expect, it } from "vitest";
import { startHarness, type TestHarness } from "../helpers/harness.js";
import { createMember } from "../../src/control/auth/owner.js";

// PA_REGISTER_IN_APP_ONLY: accounts are made in the phone apps, signing in works everywhere.
let h: TestHarness;
const IPHONE_APP = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const IPAD_APP = "Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const ANDROID_APP = "Mozilla/5.0 (Linux; Android 16; Pixel 9 Build/BP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/159.0.0.0 Mobile Safari/537.36";
const IPHONE_SAFARI = `${IPHONE_APP.replace("Mobile/", "Version/26.1 Mobile/")} Safari/604.1`;
const CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const MAC_APP = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const closed: Array<[string, string, string]> = [
  ["a browser", CHROME, "web"], ["the Mac app", MAC_APP, "mac"], ["iPhone Safari", IPHONE_SAFARI, "web"],
  ["a script naming the app", "curl/8.18.0", "ios"], ["a browser naming the app", CHROME, "android"], ["Safari naming the app", IPHONE_SAFARI, "ios"], ["no platform", IPHONE_APP, ""],
];
const headers = (ua: string, platform: string) => ({ "content-type": "application/json", "user-agent": ua, ...(platform ? { "x-client-platform": platform } : {}) });
const post = (path: string, ua: string, platform: string, body: unknown = {}) => h.request(path, { method: "POST", headers: headers(ua, platform), body: JSON.stringify(body) });
const registerInApp = async (ua: string, platform: string) => ((await (await h.request("/api/auth/session", { headers: headers(ua, platform) })).json()) as { registerInApp: boolean }).registerInApp;

beforeAll(async () => { h = await startHarness({ PA_REGISTER_IN_APP_ONLY: "1" }); });
afterAll(async () => { await h?.shutdown(); });

it.each(closed)("takes no registration step from %s", async (_name, ua, platform) => {
  const accounts = () => (h.ctx.db.prepare("SELECT count(*) AS n FROM owners").get() as { n: number }).n;
  const before = accounts();
  for (const path of ["/api/auth/register", "/api/auth/register/code", "/api/auth/google/register", "/api/auth/apple/register"]) {
    const res = await post(path, ua, platform, { email: "bot@example.com", password: "bot-password-1234" });
    expect([path, res.status, ((await res.json()) as { error: string }).error]).toEqual([path, 403, "register_in_app"]);
  }
  expect(accounts()).toBe(before);
  expect(await registerInApp(ua, platform)).toBe(true);
});

it.each([["iphone", IPHONE_APP, "ios"], ["ipad", IPAD_APP, "ios"], ["android", ANDROID_APP, "android"]])("registers from the %s app", async (name, ua, platform) => {
  expect(await registerInApp(ua, platform)).toBe(false);
  const res = await post("/api/auth/register", ua, platform, { email: `${name}@example.com`, password: "app-password-1234" });
  expect(res.status).toBe(200);
});

it("signs an existing account in from a browser", async () => {
  await createMember(h.ctx.db, "carol", "carol-password-123");
  expect((await post("/api/auth/login", CHROME, "web", { username: "carol", password: "carol-password-123" })).status).toBe(200);
});
