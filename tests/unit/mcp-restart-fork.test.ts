import { afterEach, expect, it } from "vitest";
import { Logger } from "../../src/common/logger.js";
import { AgentManager } from "../../src/control/codex/manager.js";
import { openDb } from "../../src/control/db.js";
import { FakeCodex, testConfig } from "../helpers/harness.js";

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const cleanups: Array<() => void> = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

it("continues a thread whose tool servers failed to start on a fork, which starts them again", async () => {
  const codex = new FakeCodex();
  const db = openDb(":memory:");
  const agent = new AgentManager({ cfg: testConfig("/tmp/pa-mcp-fork", 1), db, log: new Logger("error", undefined, false), codex });
  cleanups.push(() => { agent.shutdown(); db.close(); });
  await agent.init();
  const conv = agent.createConversation({ title: "phone" });
  const status = (threadId: string, name: string, s: string) =>
    db.prepare("INSERT INTO events (conversation_id, turn_id, type, payload, created_at) VALUES (?, NULL, 'mcpServer/startupStatus/updated', ?, ?)")
      .run(conv.id, JSON.stringify({ threadId, name, status: s }), Date.now());

  agent.submitTurn({ conversationId: conv.id, text: "one", clientMessageId: "m1" });
  await tick();
  const first = codex.startedTurns[0]!.threadId;
  // The phone's Mac was offline as the thread started; so was a server the person added, which works by the next message.
  status(first, "aio_kb", "ready");
  status(first, "aio_phone", "starting");
  status(first, "aio_phone", "failed");
  status(first, "playwright", "failed");
  codex.completeTurn(codex.startedTurns[0]!.turnId);
  await tick();

  agent.submitTurn({ conversationId: conv.id, text: "two", clientMessageId: "m2" });
  await tick();
  expect(codex.forkedThreads).toHaveLength(1);
  expect(codex.forkedThreads[0]!.from).toBe(first);
  const forked = codex.forkedThreads[0]!.threadId;
  expect(codex.startedTurns[1]!.threadId).toBe(forked);
  status(forked, "aio_phone", "ready");
  status(forked, "playwright", "ready");
  codex.completeTurn(codex.startedTurns[1]!.turnId);
  await tick();

  // Started on the fork: the next turn simply resumes it.
  agent.submitTurn({ conversationId: conv.id, text: "three", clientMessageId: "m3" });
  await tick();
  expect(codex.forkedThreads).toHaveLength(1);
  expect(codex.startedTurns[2]!.threadId).toBe(forked);
});

it("continues a thread that began before the execution environments on a fork, which has aio_env", async () => {
  const codex = new FakeCodex();
  const db = openDb(":memory:");
  const cfg = testConfig("/tmp/pa-mcp-fork-env", 1);
  const agent = new AgentManager({ cfg, db, log: new Logger("error", undefined, false), codex });
  cleanups.push(() => { agent.shutdown(); db.close(); });
  await agent.init();
  const conv = agent.createConversation({ title: "iphone" });
  const status = (threadId: string, name: string) =>
    db.prepare("INSERT INTO events (conversation_id, turn_id, type, payload, created_at) VALUES (?, NULL, 'mcpServer/startupStatus/updated', ?, ?)")
      .run(conv.id, JSON.stringify({ threadId, name, status: "ready" }), Date.now());

  agent.submitTurn({ conversationId: conv.id, text: "one", clientMessageId: "m1" });
  await tick();
  const first = codex.startedTurns[0]!.threadId;
  status(first, "aio_kb");
  status(first, "aio_ios");
  codex.completeTurn(codex.startedTurns[0]!.turnId);
  await tick();

  // Nothing changed for the account: the thread goes on as it is.
  agent.submitTurn({ conversationId: conv.id, text: "two", clientMessageId: "m2" });
  await tick();
  expect(codex.forkedThreads).toHaveLength(0);
  codex.completeTurn(codex.startedTurns[1]!.turnId);
  await tick();

  // The environments are turned on for the account: Codex keeps a thread's tool servers as they began.
  cfg.env = { url: "http://host.docker.internal:1/env" };
  agent.submitTurn({ conversationId: conv.id, text: "three", clientMessageId: "m3" });
  await tick();
  expect(codex.forkedThreads).toHaveLength(1);
  expect(codex.forkedThreads[0]!.from).toBe(first);
  const forked = codex.forkedThreads[0]!.threadId;
  expect(codex.startedTurns[2]!.threadId).toBe(forked);
  status(forked, "aio_kb");
  status(forked, "aio_env");
  codex.completeTurn(codex.startedTurns[2]!.turnId);
  await tick();

  agent.submitTurn({ conversationId: conv.id, text: "four", clientMessageId: "m4" });
  await tick();
  expect(codex.forkedThreads).toHaveLength(1);
  expect(codex.startedTurns[3]!.threadId).toBe(forked);
});

it("records a tool server's status when it changes, not each time Codex repeats it, and nothing for notifications nobody reads", async () => {
  const codex = new FakeCodex();
  const db = openDb(":memory:");
  const agent = new AgentManager({ cfg: testConfig("/tmp/pa-mcp-status", 1), db, log: new Logger("error", undefined, false), codex });
  cleanups.push(() => { agent.shutdown(); db.close(); });
  await agent.init();
  const conv = agent.createConversation({ title: "status" });
  agent.submitTurn({ conversationId: conv.id, text: "one", clientMessageId: "m1" });
  await tick();
  const { threadId, turnId } = codex.startedTurns[0]!;
  const say = (name: string, status: string) => codex.emitNotification("mcpServer/startupStatus/updated", { threadId, name, status, error: null });
  for (const status of ["starting", "ready", "ready", "ready", "failed", "failed", "ready"]) say("aio_kb", status);
  say("aio_env", "ready");
  for (const method of ["account/rateLimits/updated", "turn/moderationMetadata", "turn/diff/updated", "thread/settings/updated"]) codex.emitNotification(method, { threadId, turnId });
  const recorded = (db.prepare("SELECT type, payload FROM events WHERE conversation_id = ? AND type LIKE '%/%' ORDER BY id").all(conv.id) as Array<{ type: string; payload: string }>)
    .map((e) => { const p = JSON.parse(e.payload) as { name?: string; status?: string }; return p.name ? `${p.name} ${p.status}` : e.type; });
  expect(recorded.filter((r) => r.startsWith("aio_"))).toEqual(["aio_kb starting", "aio_kb ready", "aio_kb failed", "aio_kb ready", "aio_env ready"]);
  expect(recorded.filter((r) => /rateLimits|moderation|diff|settings/.test(r))).toEqual([]);
});
