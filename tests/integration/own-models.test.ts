import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { login, startHarness, type TestHarness } from "../helpers/harness.js";
import { createMember } from "../../src/control/auth/owner.js";
import { OwnModels } from "../../src/control/ownModels.js";
import { MemberModelGateway } from "../../src/control/memberModelGateway.js";
import { memberConfig, UserRuntimes } from "../../src/control/tenants.js";
import { openDb, type Db } from "../../src/control/db.js";
import { UsageLedger } from "../../src/control/usage.js";
import { quotaStatus } from "../../src/control/quota.js";
import type { Config } from "../../src/control/config.js";

const OPENAI = "sk-proj-openaiKey_0123456789", ANTHROPIC = "sk-ant-api03-anthropicKey_0123456789";
let h: TestHarness, provider: http.Server, base: string, own: OwnModels, userId: string, headers: Record<string, string>;
let users: UserRuntimes, memberDb: Db, memberCfg: Config, gateway: MemberModelGateway;
const seen: Array<{ url: string; headers: http.IncomingHttpHeaders; body: any }> = [];
/** What the fake provider answers a key check with. */
let models: { status: number; ids: string[] };

beforeAll(async () => {
  provider = http.createServer(async (req, res) => {
    let data = ""; for await (const chunk of req) data += chunk;
    seen.push({ url: req.url!, headers: req.headers, body: data ? JSON.parse(data) : null });
    if (req.url!.includes("/models")) { res.writeHead(models.status, { "content-type": "application/json" }).end(JSON.stringify({ data: models.ids.map((id) => ({ id })) })); return; }
    if (seen.at(-1)!.body?.input === "revoked") { res.writeHead(401).end("{}"); return; }
    res.setHeader("content-type", "text/event-stream"); res.end("data: done\n\n");
  });
  await new Promise<void>((r) => provider.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  h = await startHarness();
  own = h.ctx.ownModels = new OwnModels(h.ctx.db, h.dataDir, { openai: `${base}/v1`, anthropic: base });
  userId = (await createMember(h.ctx.db, "keyholder", "member-password-123")).id;
  memberDb = openDb(":memory:");
  memberDb.prepare("INSERT INTO owners(id,username,role,password_hash,password_salt,password_params,created_at) VALUES (?,'keyholder','member','x','x','{}',0)").run(userId);
  gateway = new MemberModelGateway({ ...h.ctx.cfg, memberModelPort: 0 }, h.ctx.log);
  gateway.own = own;
  gateway.quota = async () => ({ limit: 1, used: 2, resetsAt: Date.now() + 1000, exceeded: true });
  await gateway.start();
  users = new UserRuntimes(h.ctx, async (opts) => { memberCfg = opts!.config!; return { ctx: { ...h.ctx, cfg: memberCfg, db: memberDb }, db: memberDb, shutdown: async () => {} }; }, gateway);
  h.ctx.runtimeForUser = (id) => users.resolve(id);
  h.ctx.changeOwnModel = (id, change) => users.changeOwnModel(id, change);
  await users.resolve(userId);
  const res = await h.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "keyholder", password: "member-password-123" }) });
  const cookies = res.headers.getSetCookie();
  headers = { "content-type": "application/json", cookie: cookies.map((s) => s.split(";")[0]).join("; "), "x-csrf-token": decodeURIComponent(/pa_csrf=([^;]+)/.exec(cookies.join(";"))![1]!) };
});
beforeEach(async () => {
  models = { status: 200, ids: ["gpt-6.2-sol", "gpt-6.1-terra", "claude-sonnet-5-5", "claude-opus-5-5", "text-embedding-9"] };
  memberDb.exec("DELETE FROM turns; DELETE FROM conversations");
  for (const p of ["openai", "anthropic"]) await call("DELETE", p);
  seen.length = 0;
});
afterAll(async () => {
  gateway?.close(); await users?.shutdown(); await h?.shutdown();
  provider.closeAllConnections(); await new Promise<void>((r) => provider.close(() => r()));
});

const call = async (method: string, route: string, body?: unknown) => {
  const res = await h.request(`/api/model-keys${route && `/${route}`}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() as any };
};
const ask = (route: "v1/responses" | "anthropic/v1/messages", body: unknown) => fetch(`http://127.0.0.1:${gateway.port}/u/${userId}/${route}`, {
  method: "POST", body: JSON.stringify(body),
  headers: { authorization: `Bearer ${fs.readFileSync(path.join(memberCfg.dataDir, "model-token"), "utf8")}`, "content-type": "application/json", "anthropic-beta": "claude-code-20250219,oauth-2025-04-20" },
});

it("keeps a checked key encrypted, answers with its last four characters only, and offers the models it reaches", async () => {
  const saved = await call("PUT", "openai", { key: ` ${OPENAI}\n` });
  expect(saved).toMatchObject({ status: 200, cache: "no-store", body: { choice: null, keys: { openai: { hint: OPENAI.slice(-4) }, anthropic: null } } });
  expect(saved.body.keys.openai.models.map((m: any) => m.id)).toEqual(["gpt-6.2-sol", "gpt-6.1-terra"]);
  expect(seen[0]).toMatchObject({ url: "/v1/models", headers: { authorization: `Bearer ${OPENAI}` } });
  await call("PUT", "anthropic", { key: ANTHROPIC });
  expect(seen[1]!.headers).toMatchObject({ "x-api-key": ANTHROPIC });
  const read = JSON.stringify((await call("GET", "")).body), stored = JSON.stringify([h.ctx.db.prepare("SELECT * FROM model_keys").all(), h.ctx.db.prepare("SELECT * FROM audit_log").all()]);
  for (const text of [read, stored]) for (const key of [OPENAI, ANTHROPIC]) expect(text).not.toContain(key.slice(3, -4));
  expect(fs.statSync(path.join(h.dataDir, "model-keys-key")).mode & 0o777).toBe(0o600);
});

it("refuses what is not a working API key, and keeps nothing of it", async () => {
  // A Claude subscription login, the other provider's key, and nonsense never leave the host.
  for (const [p, key] of [["anthropic", "sk-ant-oat01-subscription_0123456789"], ["openai", ANTHROPIC], ["anthropic", OPENAI], ["openai", "hello"], ["openai", null]] as const) {
    expect(await call("PUT", p, { key })).toMatchObject({ status: 400, body: { error: "bad_key" } });
  }
  expect(seen).toHaveLength(0);
  models.status = 401;
  expect(await call("PUT", "openai", { key: OPENAI })).toMatchObject({ status: 400, body: { error: "key_rejected" } });
  models.status = 500;
  expect(await call("PUT", "openai", { key: OPENAI })).toMatchObject({ status: 502, body: { error: "provider_unreachable" } });
  models = { status: 200, ids: ["text-embedding-9"] };
  expect(await call("PUT", "openai", { key: OPENAI })).toMatchObject({ status: 400, body: { error: "no_models" } });
  expect((await call("GET", "")).body.keys).toEqual({ openai: null, anthropic: null });
  // A restricted key that may not list models is kept, with every offered model.
  models.status = 403;
  expect((await call("PUT", "openai", { key: OPENAI })).body.keys.openai.models).toHaveLength(3);
});

it("runs on the chosen key at once: its harness, model and effort, and no daily limit", async () => {
  expect(memberCfg).toMatchObject({ memberModel: "gpt-6.3-astra", assignedModel: "gpt-6.3-astra" });
  expect(await call("PUT", "choice", { provider: "anthropic", model: "claude-opus-5-5" })).toMatchObject({ status: 400, body: { error: "no_key" } });
  await call("PUT", "anthropic", { key: ANTHROPIC });
  expect(await call("PUT", "choice", { provider: "anthropic", model: "claude-fable-5-2" })).toMatchObject({ status: 400, body: { error: "bad_model" } });
  expect(await call("PUT", "choice", { provider: "anthropic", model: "claude-opus-5-5", effort: "ultra" })).toMatchObject({ status: 400, body: { error: "bad_effort" } });
  const chosen = await call("PUT", "choice", { provider: "anthropic", model: "claude-opus-5-5", effort: "xhigh" });
  expect(chosen.body.choice).toEqual({ provider: "anthropic", model: "claude-opus-5-5", effort: "xhigh" });
  expect(memberCfg).toMatchObject({ memberModel: "claude-opus-5-5", memberEffort: "xhigh", assignedModel: "gpt-6.3-astra", ownModel: { provider: "anthropic" }, bridge: { models: ["gpt-6.2-sol"] } });
  expect(await (await h.request("/api/account/quota", { headers })).json()).toEqual({ limited: false, ownKey: true });
  await call("PUT", "openai", { key: OPENAI });
  await call("PUT", "choice", { provider: "openai", model: "gpt-6.1-terra", effort: null });
  expect(memberCfg).toMatchObject({ memberModel: "gpt-6.1-terra", bridge: { models: ["gpt-6.1-terra"] } });
  expect(memberCfg.memberEffort).toBeUndefined();
  // Removing the key in use returns the account to the platform's assignment.
  expect((await call("DELETE", "openai")).body.choice).toBeNull();
  expect(memberCfg).toMatchObject({ memberModel: "gpt-6.3-astra", bridge: { models: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra"] } });
  expect(memberCfg.ownModel).toBeUndefined();
});

it("changes nothing in use while a task runs, but still takes a key that is not in use", async () => {
  await call("PUT", "openai", { key: OPENAI });
  await call("PUT", "choice", { provider: "openai", model: "gpt-6.2-sol" });
  memberDb.prepare("INSERT INTO conversations (id,owner_id,title,created_at,updated_at) VALUES ('c','x','t',0,0)").run();
  memberDb.prepare("INSERT INTO turns (id,conversation_id,client_message_id,input_text,status,created_at) VALUES ('t','c','m','x','running',0)").run();
  for (const [method, route, body] of [["PUT", "choice", { provider: null }], ["DELETE", "openai", undefined], ["PUT", "openai", { key: OPENAI }]] as const) {
    expect(await call(method, route, body)).toMatchObject({ status: 409, body: { error: "task_running" } });
  }
  expect(own.active(userId)?.provider).toBe("openai");
  expect((await call("PUT", "anthropic", { key: ANTHROPIC })).status).toBe(200);
  memberDb.exec("UPDATE turns SET status='completed'");
  expect((await call("PUT", "choice", { provider: null })).body.choice).toBeNull();
});

it("sends an account on its own key to that provider with that key alone, never on the platform's login", async () => {
  // Over the platform's daily limit here, and on no key yet: nothing passes, and Claude is not this account's.
  expect((await ask("v1/responses", { model: "x" })).status).toBe(429);
  expect((await ask("anthropic/v1/messages", { model: "x" })).status).toBe(403);
  await call("PUT", "anthropic", { key: ANTHROPIC });
  // A saved key that is not chosen is not used.
  expect((await ask("anthropic/v1/messages", { model: "x" })).status).toBe(403);
  await call("PUT", "choice", { provider: "anthropic", model: "claude-opus-5-5" });
  seen.length = 0;
  expect((await ask("anthropic/v1/messages", { model: "claude-opus-5-5" })).status).toBe(200);
  expect(seen[0]).toMatchObject({ url: "/v1/messages", headers: { "x-api-key": ANTHROPIC, "anthropic-beta": "claude-code-20250219" }, body: { model: "claude-opus-5-5" } });
  expect(seen[0]!.headers.authorization).toBeUndefined();
  // The assigned GPT stays the platform's, under its limit.
  expect((await ask("v1/responses", { model: "x" })).status).toBe(429);

  await call("PUT", "openai", { key: OPENAI });
  await call("PUT", "choice", { provider: "openai", model: "gpt-6.1-terra" });
  seen.length = 0;
  expect((await ask("v1/responses", { model: "gpt-6.1-terra", store: true, reasoning: { effort: "xhigh" } })).status).toBe(200);
  expect(seen[0]).toMatchObject({ url: "/v1/responses", headers: { authorization: `Bearer ${OPENAI}` }, body: { model: "gpt-6.1-terra", store: false, reasoning: { effort: "xhigh" } } });
  expect(seen[0]!.headers["chatgpt-account-id"]).toBeUndefined();
  // A key that stops working fails the request; it is asked once and nothing else is.
  seen.length = 0;
  expect((await ask("v1/responses", { input: "revoked" })).status).toBe(401);
  expect(seen).toHaveLength(1);
  // So does one that can no longer be read.
  h.ctx.db.exec("UPDATE model_keys SET secret='v1:AAAA:AAAA:AAAA'");
  expect((await ask("v1/responses", { model: "gpt-6.1-terra" })).status).toBe(502);
  expect(seen).toHaveLength(1);
});

it("keeps use on the account's own key out of the platform's daily limit", () => {
  const db = openDb(":memory:");
  let mine = true;
  const ledger = new UsageLedger(db, userId, (p) => mine && p === "anthropic");
  ledger.claude({ uuid: "a", usage: { input_tokens: 500, output_tokens: 1 } }, "s", false);
  expect(quotaStatus(db).used).toBe(0);
  ledger.codex({ threadId: "t", tokenUsage: { total: { inputTokens: 20, outputTokens: 1 }, last: { inputTokens: 20, outputTokens: 1 } } });
  mine = false;
  ledger.claude({ uuid: "b", usage: { input_tokens: 30, output_tokens: 1 } }, "s", false);
  expect(quotaStatus(db).used).toBe(52);
  db.close();
});

it("is for members only", async () => {
  const auth = await login(h);
  expect((await h.request("/api/model-keys", { headers: { cookie: auth.cookie } })).status).toBe(404);
  expect((await h.request("/api/model-keys")).status).toBe(401);
  // Without the service no Claude address is handed to a GPT member.
  const plain = new MemberModelGateway({ ...h.ctx.cfg, memberModelPort: 0 }, h.ctx.log), cfg = memberConfig(h.ctx.cfg, "user_plain", 18090);
  plain.provision(cfg);
  expect(cfg.claudeCode.gatewayUrl).toBeUndefined();
});
