import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb, type Db } from "../../src/control/db.js";
import { Analytics } from "../../src/control/analytics.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aio-retention-")), stores: Db[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const open = (file: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); const db = openDb(file); stores.push(db); return db; };

// Noon UTC on a Tuesday; d(n) is n days earlier.
const now = Date.parse("2026-10-13T12:00:00Z"), d = (n: number) => now - n * 86_400_000;
const owner = (db: Db, id: string, role: string, at: number, email: string) =>
  db.prepare("INSERT INTO owners (id,username,role,email,password_hash,password_salt,password_params,created_at) VALUES (?,?,?,?,'h','s','{}',?)").run(id, id, role, email, at);

it("counts who came back and who asked again by the person's own activity, leaving out windows not over yet", () => {
  const central = open(path.join(dir, "personal-agent.sqlite")), events = new Analytics(central, undefined, d(60));
  owner(central, "owner_1", "owner", d(50), "o@example.com");
  owner(central, "made", "member", d(30), "made@example.com"); // the owner made it: no sign-up event
  const join = (id: string, days: number, email = `${id}@example.com`) => {
    owner(central, id, "member", d(days), email);
    events.track("signup", { userId: id }, d(days));
    const db = open(path.join(dir, "users", id, "agent.sqlite"));
    owner(db, id, "member", d(days), email);
    let n = 0;
    const conversation = () => { db.prepare("INSERT INTO conversations (id,owner_id,title,created_at,updated_at) VALUES (?,?,'t',1,1)").run(`c${++n}`, id); return `c${n}`; };
    conversation();
    return {
      task: (at: number, schedule: string | null = null, status = "completed") => db.prepare("INSERT INTO tasks (id,client_message_id,conversation_id,title,input_text,status,created_at,schedule_id) VALUES (?,?,?,'t','secret words',?,?,?)").run(`t${++n}`, `web:${n}`, conversation(), status, at, schedule),
      schedule: (timezone: string, builtin: string | null) => db.prepare("INSERT INTO schedules (id,owner_id,title,instruction,spec_json,timezone,resources_json,status,created_at,updated_at,builtin) VALUES (?,?,'t','i','{}',?,'[]','active',1,1,?)").run(`s${++n}`, id, timezone, builtin),
    };
  };
  const stays = join("stays", 20);
  stays.task(d(20)); stays.task(d(19)); stays.task(d(10));
  const looks = join("looks", 20); // opens again on day 3, but only a schedule ran
  looks.task(d(20)); looks.task(d(17), "s"); events.track("app_open", { userId: "looks" }, d(17));
  const fails = join("fails", 9);
  fails.task(d(9), null, "failed");
  const fresh = join("fresh", 1); // day 1 is today: not over yet
  fresh.task(d(1));
  fresh.schedule("Asia/Shanghai", "daily_feed"); fresh.schedule("America/Los_Angeles", null); fresh.schedule("Asia/Shanghai", null);
  join("ours", 20, "ours@clawpage.ai");

  const out = execFileSync(process.execPath, ["--no-warnings", "scripts/retention-report.mjs"], { encoding: "utf8", env: { ...process.env, PA_DATA_DIR: dir, PA_BROWSER_TIMEZONE: "UTC", RETENTION_NOW: String(now) } });
  const report = JSON.parse(out);
  expect(report.all.signups).toBe(5);
  expect(report.withoutPlaceholderEmail).toEqual({
    signups: 4, activated: 3,
    day1: { elapsed: 3, notYetDue: 1, opened: 1, asked: 1 },
    days1to7: { elapsed: 3, notYetDue: 1, opened: 2, asked: 1 },
    days8to14: { elapsed: 2, notYetDue: 2, opened: 1, asked: 1 },
  });
  expect(report.promises).toEqual({ accountsWithSchedules: 1, activeSchedules: 2, inAnotherZone: 1, accountsWithoutNotifications: 1 });
  expect(out).not.toMatch(/secret|example\.com|stays|fresh/);
});
