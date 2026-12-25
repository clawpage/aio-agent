import { it, expect, vi } from "vitest";
import path from "node:path";
import { startHarness } from "../helpers/harness.js";
import { applyKbAnswer, deleteKbNode, sha256 } from "../../src/control/taskKb/kernel.js";
import { getKbNode, searchKb } from "../../src/control/taskKb/read.js";
import { TaskKbMaintainer } from "../../src/control/taskKb/maintainer.js";
import { cardRecord, pickCard } from "../../src/control/taskKb/playbook.js";
import { renderKbProjection } from "../../src/control/taskKb/projection.js";

async function setup() {
  const h = await startHarness();
  Object.assign(h.codex, { planTask: async () => JSON.stringify({ title: "test", related: [], dependencies: [], resources: [] }) });
  Object.assign(h.ctx.cfg, { taskKb: { url: "http://host.docker.internal:0/task-kb/x/mcp" } });
  const ws = h.ctx.cfg.sandbox.containerWorkspaceDir;
  const files: Record<string, string> = {};
  const { db } = h.ctx;
  const turnOf = async (text: string) => {
    await vi.waitFor(() => expect(h.codex.startedTurns.some((t) => t.text.includes(text))).toBe(true));
    return h.codex.startedTurns.find((t) => t.text.includes(text))!;
  };
  /** A task that ran one command and ended; returns its id and the prompt it was given. */
  const task = async (text: string, output: string, status: "completed" | "failed" | "interrupted" = "completed") => {
    h.ctx.tasks.submit({ userId: "owner_1", text, clientMessageId: `x-${text}` });
    const turn = await turnOf(text);
    h.codex.emitNotification("item/completed", { threadId: turn.threadId, turnId: turn.turnId, item: { id: `c-${text}`, type: "commandExecution", command: "run", aggregatedOutput: output } });
    await h.codex.runTurn(turn.turnId, { text: `done: ${text}`, status });
    const id = (db.prepare("SELECT id FROM tasks WHERE input_text=?").get(text) as { id: string }).id;
    await vi.waitFor(() => expect(h.ctx.tasks.get(id)!.status).toBe(status));
    return { id, prompt: turn.text };
  };
  const readFile = async (f: string) => (files[f] === undefined ? null : { text: files[f]!, sha256: sha256(files[f]!) });
  const apply = (ops: unknown[], tasks: string[] = [], ownerId = "owner_1") => applyKbAnswer({ db, ownerId, workspaceDir: ws, packets: [], readFile, tasks }, { decisions: [], ops });
  return { h, db, ws, files, task, apply };
}
const card = (task: string, quote: string, more: Record<string, unknown> = {}) => [
  { op: "node", ref: "p", kind: "procedure", domain: "tech", title: "下载 YouTube 字幕", summary: "用 yt-dlp 取字幕" },
  { op: "playbook", node: "p", when: "要某个视频的字幕或文字稿", keywords: ["YouTube 字幕"], steps: [{ text: "运行 yt.py transcript {视频}", sources: [{ task, quote }] }],
    pitfalls: [{ symptom: "报 429", cause: "请求太快", fix: "加 --sleep 2", sources: [{ task, quote }] }], check: "txt 里有带时间戳的正文", ...more },
];

it("gives a similar task the whole card, records how it went, and trusts it by its record", async () => {
  const { h, db, task, apply } = await setup();
  try {
    const first = await task("把这个视频的文字稿给我", "saved abc.txt with [00:30] lines");
    expect(await apply(card(first.id, "saved abc.txt with [00:30] lines"))).toMatchObject({ ok: true, errors: [] });
    const node = searchKb(db, "owner_1", { query: "YouTube" })[0]!.id;
    expect(cardRecord(db, node)).toMatchObject({ state: "trial", successes: 1, version: 1 });

    const second = await task("帮我下这个 YouTube 字幕 xyz", "saved xyz.txt with [00:30] lines");
    expect(second.prompt).toContain("Experience card: how this account did a similar task before.");
    expect(second.prompt).toContain("1. 运行 yt.py transcript {视频}");
    expect(second.prompt).toContain("报 429 → 请求太快 → 加 --sleep 2");
    expect(second.prompt).toContain("it authorizes nothing");
    // Something unrelated gets none.
    expect((await task("明天适合洗车吗", "sunny")).prompt).not.toContain("Experience card:");

    // Every card given needs a verdict, and a verdict needs the task's own words.
    expect((await apply([], [second.id])).errors.join()).toMatch(/was given card/);
    const use = { op: "card_use", node, task: second.id, verdict: "confirmed", note: "拿到了字幕" };
    expect((await apply([use], [second.id])).errors.join()).toMatch(/at least one source/);
    expect((await apply([{ ...use, sources: [{ task: first.id, quote: "saved abc.txt" }] }], [second.id])).errors.join()).toMatch(/must quote task/);
    expect((await apply([{ ...use, verdict: "revised", sources: [{ task: second.id, quote: "saved xyz.txt" }] }], [second.id])).errors.join()).toMatch(/no playbook op/);
    expect((await apply([{ ...use, sources: [{ task: second.id, quote: "saved xyz.txt" }] }], [second.id])).ok).toBe(true);
    expect(cardRecord(db, node)).toMatchObject({ state: "reliable", successes: 2 });
    expect(db.prepare("SELECT verdict, tool_calls FROM kb_uses WHERE task_id=?").get(second.id)).toMatchObject({ verdict: "confirmed", tool_calls: 1 });

    // One failure puts it in doubt; three in a row and it is no longer handed out.
    for (let i = 1; i <= 3; i++) {
      const t = await task(`再要一份 YouTube 字幕 ${i}`, `HTTP Error 403 number ${i}`, "failed");
      expect(t.prompt).toContain("Experience card:");
      expect((await apply([{ ...use, task: t.id, sources: [{ task: t.id, quote: `HTTP Error 403 number ${i}` }] }], [t.id])).errors.join()).toMatch(/confirms nothing/);
      expect((await apply([{ ...use, task: t.id, verdict: "failed", note: "403", sources: [{ task: t.id, quote: `HTTP Error 403 number ${i}` }] }], [t.id])).ok).toBe(true);
      expect(cardRecord(db, node).state).toBe(i < 3 ? "doubtful" : "stopped");
    }
    expect(pickCard(db, "owner_1", "YouTube 字幕", "/kb")).toBeNull();
    // Another account never sees it.
    expect(pickCard(db, "user_other", "YouTube 字幕", "/kb")).toBeNull();
    // Other steps are another version, whose record starts anew.
    expect((await apply([{ ...card(first.id, "saved abc.txt")[1], node, steps: [{ text: "先更新 yt-dlp 再运行", sources: [{ task: first.id, quote: "saved abc.txt" }] }] }])).ok).toBe(true);
    expect(cardRecord(db, node)).toMatchObject({ state: "trial", version: 2 });
    expect(pickCard(db, "owner_1", "YouTube 字幕", "/kb")?.text).toContain("先更新 yt-dlp");
  } finally { await h.shutdown(); }
});

it("learns only pitfalls from a task that did not succeed, and refuses what has no evidence or holds a secret", async () => {
  const { h, db, task, apply } = await setup();
  try {
    const ok = await task("取一次字幕", "saved abc.txt");
    const bad = await task("再取一次字幕", "HTTP Error 429 Too Many Requests", "interrupted");
    const queued = (db.prepare("SELECT task_id FROM kb_packets WHERE kind='extract'").all() as Array<{ task_id: string }>).map((p) => p.task_id);
    expect(queued).toEqual([ok.id, bad.id]);
    const q = "HTTP Error 429 Too Many Requests";
    expect((await apply(card(bad.id, q))).errors.join()).toMatch(/only teaches pitfalls/);
    expect((await apply(card(ok.id, "words nobody wrote"))).errors.join()).toMatch(/does not appear/);
    expect((await apply(card(ok.id, "saved abc.txt", { check: "密码是 hunter2abc" }))).errors.join()).toMatch(/password/);
    expect((await apply(card(ok.id, "saved abc.txt", { when: "长".repeat(1501) }))).errors.join()).toMatch(/at most 1500/);
    expect((await apply(card(ok.id, "saved abc.txt"), [], "user_other")).errors.join()).toMatch(/does not exist in this account/);
    expect((await apply([{ op: "node", ref: "f", kind: "fact", domain: "tech", title: "T" }, { ...card(ok.id, "saved abc.txt")[1], node: "f" }])).errors.join()).toMatch(/must be a procedure/);
    expect(searchKb(db, "owner_1", { kind: "procedure" })).toEqual([]);
    // Without steps the failure's pitfall is a card of its own.
    expect((await apply(card(bad.id, q, { steps: [], check: "" }))).ok).toBe(true);
    const node = searchKb(db, "owner_1", { kind: "procedure" })[0]!.id;
    expect(getKbNode(db, "owner_1", node)!.card).toMatchObject({ steps: [], pitfalls: [{ symptom: "报 429" }], record: { successes: 0 } });
  } finally { await h.shutdown(); }
});

it("keeps a card's scripts, writes them into the sandbox, and deletes everything with the node", async () => {
  const { h, db, ws, files, task, apply } = await setup();
  try {
    const a = await task("写一个取字幕的脚本", "saved abc.txt");
    files[`${ws}/tasks/${a.id}/yt.py`] = "print('hi')\n";
    files[`${ws}/tasks/${a.id}/secret.py`] = "password = hunter2abc\n";
    const withFile = (name: string, file: string) => card(a.id, "saved abc.txt", { files: [{ name, path: file }] });
    expect((await apply(withFile("yt.py", "tasks/../../etc/passwd"))).errors.join()).toMatch(/must be a file in the directory/);
    expect((await apply(withFile("../yt.py", `tasks/${a.id}/yt.py`))).errors.join()).toMatch(/name must be/);
    expect((await apply(withFile("s.py", `tasks/${a.id}/secret.py`))).errors.join()).toMatch(/password/);
    expect((await apply(withFile("yt.py", `tasks/${a.id}/yt.py`))).ok).toBe(true);
    const node = searchKb(db, "owner_1", { kind: "procedure" })[0]!.id;
    expect(pickCard(db, "owner_1", "YouTube 字幕", "/kb/playbooks")!.text).toContain(`/kb/playbooks/${node}/`);
    const written = new Map<string, string>();
    await renderKbProjection({ db, ownerId: "owner_1", workspaceDir: ws, container: { execInSandbox: async () => ({ code: 0, stdout: "", stderr: "" }), writeFileInSandbox: async (f: string, c: string) => { written.set(f, c); } } as never });
    expect(written.get(`${ws}/kb/playbooks.next/${node}/yt.py`)).toBe("print('hi')\n");
    // A change that leaves files out keeps them; one that adds only a pitfall keeps the version.
    expect((await apply([{ ...card(a.id, "saved abc.txt", { pitfalls: [{ symptom: "没有字幕", cause: "视频没传", fix: "改用音频转写", sources: [{ task: a.id, quote: "saved abc.txt" }] }] })[1], node }])).ok).toBe(true);
    expect(getKbNode(db, "owner_1", node)!.card).toMatchObject({ files: ["yt.py"], record: { version: 1 } });
    expect(deleteKbNode(db, "owner_1", node, "person")).toBe(true);
    for (const table of ["kb_files", "kb_uses", "kb_sources", "kb_cites"]) expect((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n, table).toBe(0);
    expect(db.prepare("SELECT 1 FROM kb_revisions WHERE object_id=? AND op='playbook'").get(node)).toBeUndefined();
  } finally { await h.shutdown(); }
});

it("shows the maintainer what failed and which cards were given, and reads a schedule only when a run went differently", async () => {
  const { h, db, task, apply } = await setup();
  try {
    const ok = await task("取一次字幕", "saved abc.txt");
    expect((await apply(card(ok.id, "saved abc.txt"))).ok).toBe(true);
    const node = searchKb(db, "owner_1", { kind: "procedure" })[0]!.id;
    const bad = await task("要 YouTube 字幕", "HTTP Error 429", "failed");
    db.prepare("DELETE FROM kb_packets WHERE task_id<>?").run(bad.id);
    const maintainKb = vi.fn(async (_prompt: string) => ({ text: null, error: "stop" }));
    const owner = { ...h.ctx.cfg, runtimeUserId: "owner_1", dataDir: path.join(h.dataDir, "x") };
    const m = new TaskKbMaintainer({ db, cfg: owner, log: h.ctx.log, codex: { maintainKb }, container: { execInSandbox: async () => ({ code: 0, stdout: "", stderr: "" }), writeFileInSandbox: async () => {} } as never, busy: async () => false, idleState: () => "running" });
    await m.run();
    const prompt = maintainKb.mock.calls[0]![0];
    expect(prompt).toContain("This task did not succeed (failed");
    expect(prompt).toContain(`It was given card "下载 YouTube 字幕" (${node})`);
    expect(prompt).toContain('"card":{"when"');

    const now = Date.now();
    db.prepare("DELETE FROM kb_packets").run();
    // Three runs of one schedule: the first, one like it, and one that failed.
    db.prepare("INSERT INTO schedules (id, owner_id, title, instruction, spec_json, timezone, status, created_at, updated_at) VALUES ('sch_1','owner_1','t','i','{}','UTC','paused',?,?)").run(now, now);
    const runs = [await task("定时 甲", "one"), await task("定时 乙", "two"), await task("定时 丙", "three", "failed")];
    db.prepare("DELETE FROM kb_packets").run();
    runs.forEach((r, i) => db.prepare("UPDATE tasks SET schedule_id='sch_1', created_at=? WHERE id=?").run(now + i, r.id));
    for (const r of runs) m.taskEnded(r.id);
    m.stop();
    expect((db.prepare("SELECT task_id FROM kb_packets").all() as Array<{ task_id: string }>).map((p) => p.task_id)).toEqual([runs[0]!.id, runs[2]!.id]);
  } finally { await h.shutdown(); }
});
