import { it, expect } from "vitest";
import { login, startHarness } from "../helpers/harness.js";
import { createMember } from "../../src/control/auth/owner.js";
import { loginTimezone } from "../../src/control/auth/loginTimezone.js";

const feedZone = (db: { prepare(sql: string): { get(...a: unknown[]): unknown } }, owner: string) =>
  (db.prepare("SELECT timezone FROM schedules WHERE builtin='daily_feed' AND owner_id=?").get(owner) as { timezone: string } | undefined)?.timezone;
const settle = () => new Promise((r) => setTimeout(r, 50));

it("moves an account's daily feed to the time zone its browser signed in from", async () => {
  const root = await startHarness(), member = await startHarness();
  try {
    const signIn = (body: Record<string, unknown>) =>
      root.request("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(feedZone(root.ctx.db, "owner_1")).toBe(root.ctx.cfg.browser.timezone);

    // A zone that is not a real one, or none at all, leaves the feed where it was.
    for (const timeZone of ["Mars/Olympus", 42, undefined]) {
      expect((await signIn({ password: "correct horse battery staple", timeZone })).status).toBe(200);
      await settle();
      expect(feedZone(root.ctx.db, "owner_1")).toBe(root.ctx.cfg.browser.timezone);
    }
    // A wrong password moves nothing either.
    expect((await signIn({ password: "wrong", timeZone: "Asia/Tokyo" })).status).toBe(401);
    await settle();
    expect(feedZone(root.ctx.db, "owner_1")).toBe(root.ctx.cfg.browser.timezone);

    expect((await signIn({ password: "correct horse battery staple", timeZone: "Asia/Shanghai" })).status).toBe(200);
    await settle();
    expect(feedZone(root.ctx.db, "owner_1")).toBe("Asia/Shanghai");

    // A member's feed lives in its own runtime; only that one moves.
    const user = await createMember(root.ctx.db, "zone-member", "member-secret-123");
    member.ctx.db.prepare("INSERT INTO owners(id,username,role,password_hash,password_salt,password_params,created_at) VALUES (?,?,'member','x','x','{}',0)").run(user.id, user.username);
    member.ctx.cfg.runtimeUserId = user.id;
    member.ctx.tasks.init();
    expect(feedZone(member.ctx.db, user.id)).toBe(member.ctx.cfg.browser.timezone);
    root.ctx.runtimeForUser = async (id) => { if (id === user.id) return member.ctx; throw Error("unknown"); };
    root.ctx.db.prepare("DELETE FROM login_failures").run();
    expect((await signIn({ email: "zone-member", password: "member-secret-123", timeZone: "Europe/Berlin" })).status).toBe(200);
    await settle();
    expect(feedZone(member.ctx.db, user.id)).toBe("Europe/Berlin");
    expect(feedZone(root.ctx.db, "owner_1")).toBe("Asia/Shanghai");

    // Still signed in somewhere else: opening the console is enough, and the zone is not kept with the event.
    delete root.ctx.runtimeForUser;
    const auth = await login(root);
    const opened = await root.request("/api/analytics", { method: "POST", headers: { cookie: auth.cookie, "x-csrf-token": auth.csrf, "content-type": "application/json" },
      body: JSON.stringify({ name: "app_open", props: { lang: "en", timeZone: "Asia/Tokyo", ui: "1" } }) });
    expect(opened.status).toBe(204);
    await settle();
    expect(feedZone(root.ctx.db, "owner_1")).toBe("Asia/Tokyo");
    expect(root.ctx.db.prepare("SELECT props FROM analytics_events WHERE name='app_open'").all()).toEqual([{ props: JSON.stringify({ lang: "en", ui: "1" }) }]);

    // Each message keeps the system time zone of the device it was sent from; one that is not real is left out.
    const sent = async (id: string, timeZone: unknown) => {
      const res = await root.request("/api/tasks", { method: "POST", headers: { cookie: auth.cookie, "x-csrf-token": auth.csrf, "content-type": "application/json", "x-client-platform": "web" },
        body: JSON.stringify({ text: "hi", clientMessageId: id, attachments: [], timeZone }) });
      expect(res.status).toBe(202);
      return JSON.parse((root.ctx.db.prepare("SELECT sent_from FROM tasks WHERE client_message_id=?").get(id) as { sent_from: string }).sent_from).timeZone;
    };
    expect(await sent("m1", "Asia/Shanghai")).toBe("Asia/Shanghai");
    expect(await sent("m2", "Mars/Olympus")).toBeUndefined();
  } finally {
    await member.shutdown();
    await root.shutdown();
  }
});

it("accepts only real IANA zones, in their canonical spelling", () => {
  expect(loginTimezone("Asia/Shanghai")).toBe("Asia/Shanghai");
  expect(loginTimezone("asia/shanghai")).toBe("Asia/Shanghai");
  expect(loginTimezone("UTC")).toBe("UTC");
  for (const bad of ["", "Mars/Olympus", "x".repeat(65), null, 8]) expect(loginTimezone(bad)).toBeNull();
});
