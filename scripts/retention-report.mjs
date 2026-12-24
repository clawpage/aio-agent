/**
 * Do new accounts come back, and does the product keep its promises to them? Counts only (no account
 * ids, no content), read from the control plane's databases opened read-only. Definitions: docs/FEATURES.md
 * 「留存口径」. Self-contained, so it can be piped into a running container:
 *   docker exec -i aio-control-1 node --no-warnings --input-type=module - < scripts/retention-report.mjs
 * PA_DATA_DIR names the data directory, RETENTION_SINCE / RETENTION_UNTIL (YYYY-MM-DD) limit the sign-up
 * days, RETENTION_NOW (epoch ms) replaces the clock.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const dataDir = process.env.PA_DATA_DIR ?? "var";
const zone = process.env.PA_BROWSER_TIMEZONE ?? "America/Los_Angeles";
const now = Number(process.env.RETENTION_NOW) || Date.now();
const since = process.env.RETENTION_SINCE ?? "0000-01-01", until = process.env.RETENTION_UNTIL ?? "9999-12-31";
const DAY = 86_400_000;
const read = (file) => new DatabaseSync(file, { readOnly: true });
const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format;
const plus = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);

const central = read(path.join(dataDir, "personal-agent.sqlite"));
const own = new Map();
const usersDir = path.join(dataDir, "users");
for (const dir of fs.existsSync(usersDir) ? fs.readdirSync(usersDir) : []) {
  const file = path.join(usersDir, dir, "agent.sqlite");
  if (!fs.existsSync(file)) continue;
  const db = read(file);
  const id = db.prepare("SELECT owner_id AS id FROM conversations LIMIT 1").get()?.id ?? db.prepare("SELECT owner_id AS id FROM schedules LIMIT 1").get()?.id;
  if (id) own.set(id, db); else db.close();
}

const today = dayOf(now);
const members = central.prepare("SELECT id,created_at,email FROM owners WHERE role<>'owner' ORDER BY created_at").all();
const rows = [];
for (const m of members) {
  // Registered through the sign-up page or Google / Apple: accounts the owner made have no such event.
  if (!central.prepare("SELECT 1 FROM analytics_events WHERE user_id=? AND name='signup'").get(m.id)) continue;
  const day0 = dayOf(m.created_at);
  if (day0 < since || day0 > until) continue;
  // What the person typed: no scheduled runs, no supplements merged into another task, no automatic hand-backs.
  const tasks = own.get(m.id)?.prepare("SELECT t.created_at AS at,t.status FROM tasks t JOIN conversations c ON c.id=t.conversation_id WHERE c.owner_id=? AND t.schedule_id IS NULL AND t.merged_into IS NULL AND t.client_message_id NOT LIKE 'handback:%' AND t.created_at<=?").all(m.id, now) ?? [];
  const opens = central.prepare("SELECT ts FROM analytics_events WHERE user_id=? AND name IN ('app_open','page_view','task_submit') AND ts<=?").all(m.id, now);
  const asked = new Set(tasks.map((x) => dayOf(x.at))), seen = new Set([...asked, ...opens.map((x) => dayOf(x.ts))]);
  const on = (days, a, b) => [...days].some((x) => x >= plus(day0, a) && x <= plus(day0, b));
  const windowOf = (a, b) => ({ elapsed: plus(day0, b) < today, opened: on(seen, a, b), asked: on(asked, a, b) });
  rows.push({
    // The product's own placeholder address: an account made without a real mailbox, so likely one of ours.
    month: day0.slice(0, 7), placeholder: /@clawpage\.ai$/i.test(m.email ?? ""),
    activated: tasks.some((x) => x.status === "completed" && x.at - m.created_at < DAY),
    d1: windowOf(1, 1), d7: windowOf(1, 7), d14: windowOf(8, 14),
  });
}

const summary = (list) => {
  const back = (key) => {
    const elapsed = list.filter((r) => r[key].elapsed);
    return { elapsed: elapsed.length, notYetDue: list.length - elapsed.length, opened: elapsed.filter((r) => r[key].opened).length, asked: elapsed.filter((r) => r[key].asked).length };
  };
  return { signups: list.length, activated: list.filter((r) => r.activated).length, day1: back("d1"), days1to7: back("d7"), days8to14: back("d14") };
};

// Promises to people: schedules on the person's clock, and a device that can tell them.
const promises = { accountsWithSchedules: 0, activeSchedules: 0, inAnotherZone: 0, accountsWithoutNotifications: 0 };
for (const m of members) {
  const db = own.get(m.id);
  const active = db?.prepare("SELECT timezone FROM schedules WHERE owner_id=? AND builtin IS NULL AND status='active'").all(m.id) ?? [];
  if (!active.length) continue;
  const home = db.prepare("SELECT timezone FROM schedules WHERE owner_id=? AND builtin='daily_feed'").get(m.id)?.timezone ?? zone;
  promises.accountsWithSchedules++;
  promises.activeSchedules += active.length;
  promises.inAnotherZone += active.filter((s) => s.timezone !== home).length;
  if (!central.prepare("SELECT 1 FROM push_subscriptions WHERE owner_id=?").get(m.id)) promises.accountsWithoutNotifications++;
}

const real = rows.filter((r) => !r.placeholder);
console.log(JSON.stringify({
  asOf: new Date(now).toISOString(), timezone: zone,
  all: summary(rows), withoutPlaceholderEmail: summary(real), activatedOnly: summary(real.filter((r) => r.activated)),
  byMonth: Object.fromEntries([...new Set(real.map((r) => r.month))].map((m) => [m, summary(real.filter((r) => r.month === m))])),
  promises,
}, null, 2));
