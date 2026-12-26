import type { Request, Response, Router } from "express";
import { isMember, publicPayload } from "../../auth/policy.js";
import { InvalidConversationTitleError, normalizeConversationTitle, TurnConflictError, TurnInputUnsupportedError, type AgentEvent } from "../../codex/manager.js";
import type { AppContext } from "../../context.js";
import { t } from "../../i18n/index.js";
import type { RequestContext } from "../security.js";
import { ctxOf, param, asyncHandler, requireKind, requireSession } from "./route.js";

/** SSE stream of persisted conversation events with replay and revocation handling. */
function streamEvents(
  context: AppContext,
  req: Request,
  res: Response,
  ctx: RequestContext,
  conversationId: string,
  since: number,
  /** What of each event this stream carries; null leaves it out. */
  view: (event: AgentEvent) => AgentEvent | null = event => event,
): void {
  const { agent, sessions, log } = context;
  // Written later from timers and other requests' events, so the request's language is taken now.
  const m = t().http.session;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write("retry: 3000\n\n");

  const member = isMember(context.db, ctx.session!.ownerId);
  const send = (event: AgentEvent) => {
    const shown = view(event);
    if (shown) writeEvent(res, member ? publicPayload(shown) : shown);
  };
  let lastId = since;
  // Replay the full backlog in pages so long histories reconnect completely.
  const REPLAY_PAGE = 2000;
  const MAX_REPLAY = 50_000;
  let replayed = 0;
  for (;;) {
    const page = agent.listEvents(conversationId, lastId, REPLAY_PAGE);
    if (!page.length) break;
    for (const event of page) {
      send(event);
      lastId = event.id;
      replayed++;
    }
    if (page.length < REPLAY_PAGE || replayed >= MAX_REPLAY) break;
  }
  res.write(`event: replay.complete\ndata: ${JSON.stringify({ lastEventId: lastId, replayed })}\n\n`);

  const listener = (event: AgentEvent) => {
    if (event.conversationId !== conversationId) return;
    if (event.id <= lastId) return;
    lastId = event.id;
    send(event);
  };
  agent.events.on("event", listener);

  const heartbeat = setInterval(() => {
    if (!ctx.session || !sessions.isLive(ctx.session.id)) {
      res.write(`event: session.revoked\ndata: ${JSON.stringify({ message: m.expired })}\n\n`);
      cleanup();
      res.end();
      return;
    }
    res.write(`: ping ${Date.now()}\n\n`);
  }, 20_000);

  const onRevoked = (sessionId: string) => {
    if (sessionId !== ctx.session?.id) return;
    res.write(`event: session.revoked\ndata: ${JSON.stringify({ message: m.revoked })}\n\n`);
    cleanup();
    res.end();
  };
  sessions.events.on("revoked", onRevoked);

  function cleanup(): void {
    clearInterval(heartbeat);
    agent.events.off("event", listener);
    sessions.events.off("revoked", onRevoked);
  }

  res.on("close", () => {
    cleanup();
    log.debug("SSE client disconnected", { conversationId });
  });
}

/**
 * The main session's view of a process: what its turns do, its approvals, and the text of its messages.
 * Command output and tool results, most of a process's bytes, stay out; of other items only that they began or ended.
 */
function answerEvent(event: AgentEvent): AgentEvent | null {
  if (/^(turn|approval|conversation)\./.test(event.type)) return event;
  const p = (event.payload ?? {}) as { kind?: string; item?: { type?: string; id?: string } };
  if (event.type === "stream.delta") return p.kind === "item/agentMessage/delta" ? event : null;
  if (event.type !== "item/started" && event.type !== "item/completed") return null;
  return p.item?.type === "agentMessage" ? event : { ...event, payload: { item: { type: p.item?.type, id: p.item?.id } } };
}

function writeEvent(res: Response, event: AgentEvent): void {
  res.write(`id: ${event.id}\n`);
  res.write(`event: ${event.type}\n`);
  res.write(`data: ${JSON.stringify({ id: event.id, type: event.type, turnId: event.turnId, createdAt: event.createdAt, payload: event.payload })}\n\n`);
}

/** Conversations, their event stream, turns and approvals. */
export function conversationsRoutes(router: Router, context: AppContext): void {
  const { agent } = context;

  router.get(
    "/conversations",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const includeArchived = req.query.archived === "1";
      res.json({ conversations: agent.listConversations(includeArchived).filter(c => c.owner_id === ctxOf(req).session!.ownerId) });
    }),
  );
  router.post(
    "/conversations",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const title = typeof req.body?.title === "string" ? req.body.title : "";
      const model = typeof req.body?.model === "string" ? req.body.model : null;
      const cwd = typeof req.body?.cwd === "string" ? req.body.cwd : null;
      const { conversation, reused } = agent.getOrCreateConversation({ title, model, cwd });
      res.status(reused ? 200 : 201).json({ conversation, reused });
    }),
  );
  router.get(
    "/conversations/:id",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const conversation = agent.getConversation(param(req, "id"));
      if (!conversation) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json({
        conversation,
        turns: agent.listTurns(conversation.id),
        approvals: agent.listPendingRequests(conversation.id),
      });
    }),
  );
  router.patch(
    "/conversations/:id",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const id = param(req, "id");
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (context.tasks.ownsConversation(id)) {
        res.status(409).json({ error: "managed_task", message: t().http.tasks.managedTask });
        return;
      }
      if ("title" in body) {
        if (typeof body.title !== "string") {
          res.status(400).json({ error: "invalid_title", message: t().http.tasks.titleNotString });
          return;
        }
        // Validate before any mutation, so a rejected title never renames the
        // conversation or marks it as manually titled.
        let title: string;
        try {
          title = normalizeConversationTitle(body.title);
        } catch (err) {
          if (!(err instanceof InvalidConversationTitleError)) throw err;
          res.status(400).json({ error: "invalid_title", message: err.message });
          return;
        }
        const renamed = agent.renameConversation(id, title);
        if (renamed.conflict) {
          res.status(409).json({
            error: "conversation_conflict",
            message: t().http.tasks.renameConflict,
          });
          return;
        }
      }
      if (typeof body.archived === "boolean") {
        if (body.archived) {
          agent.archiveConversation(id, true);
        } else {
          const restored = agent.restoreConversation(id);
          if (restored.conflict) {
            res.status(409).json({
              error: "conversation_conflict",
              message: t().http.tasks.restoreConflict,
            });
            return;
          }
        }
      }
      const conversation = agent.getConversation(id);
      if (!conversation) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      res.json({ conversation });
    }),
  );
  router.get(
    "/conversations/:id/turns",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      res.json({ turns: agent.listTurns(param(req, "id")) });
    }),
  );
  router.get(
    "/conversations/:id/events",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      const conversationId = param(req, "id");
      if (!agent.getConversation(conversationId)) {
        res.status(404).json({ error: "not_found" });
        return;
      }
      // An EventSource reconnects with its original URL; the header it adds says what it already has.
      const sinceParam = req.get("last-event-id") ?? req.query.since;
      const since = Number.parseInt(String(sinceParam ?? "0"), 10);
      if (req.query.format === "json" && req.query.tail !== undefined) {
        // A task's process opens at its latest turns and reads older ones as the person scrolls up.
        const tail = Number.parseInt(String(req.query.tail), 10);
        const before = Number.parseInt(String(req.query.before ?? ""), 10);
        res.json(agent.listEventsTail(conversationId, Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER, Math.min(Math.max(Number.isFinite(tail) ? tail : 200, 1), 1000)));
        return;
      }
      if (req.query.format === "json") {
        res.json({ events: agent.listEvents(conversationId, Number.isFinite(since) ? since : 0) });
        return;
      }
      // The main session follows only the answer being written: from the latest turn on, without the rest of the process.
      const answer = req.query.view === "answer";
      const from = answer && !req.get("last-event-id") ? agent.latestTurnStart(conversationId) : Number.isFinite(since) ? since : 0;
      streamEvents(context, req, res, ctx, conversationId, from, answer ? answerEvent : undefined);
    }),
  );
  router.post(
    "/conversations/:id/turns",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const conversationId = param(req, "id");
      const text = typeof req.body?.text === "string" ? req.body.text : "";
      if (context.tasks.ownsConversation(conversationId)) {
        res.status(409).json({ error: "managed_task", message: t().http.tasks.relatedInMain });
        return;
      }
      const clientMessageId =
        typeof req.body?.clientMessageId === "string" && req.body.clientMessageId ? req.body.clientMessageId : `cm_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const attachments = Array.isArray(req.body?.attachments)
        ? (req.body.attachments as Array<{ path?: string; kind?: string; name?: string }>)
            .filter((a) => typeof a?.path === "string")
            .map((a) => ({ path: a.path as string, kind: a.kind === "image" ? ("image" as const) : ("file" as const), name: a.name ?? "" }))
        : [];
      if (!text.trim() && attachments.length === 0) {
        res.status(400).json({ error: "empty_message", message: t().http.tasks.emptyMessage });
        return;
      }
      try {
        // Model and effort are intentionally NOT read from the request: the saved
        // unified config is the single source of truth for later messages, so an
        // older client still sending them cannot bypass the config page.
        const { turn, duplicate } = agent.submitTurn({
          conversationId,
          text,
          clientMessageId,
          attachments,
          cwd: typeof req.body?.cwd === "string" ? req.body.cwd : null,
        });
        res.status(duplicate ? 200 : 202).json({ turn, duplicate });
      } catch (err) {
        if (err instanceof TurnConflictError) {
          res.status(409).json({ error: "message_id_conflict", message: err.message });
          return;
        }
        // A submission the selected model cannot run is a client error, not a
        // server failure: report it plainly with the model's own constraint.
        if (err instanceof TurnInputUnsupportedError) {
          res.status(400).json({ error: "input_unsupported", message: err.message });
          return;
        }
        res.status(400).json({ error: "submit_failed", message: err instanceof Error ? err.message : String(err) });
      }
    }),
  );
  router.post(
    "/conversations/:id/interrupt",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const result = await agent.interrupt(param(req, "id"));
      res.status(result.ok ? 200 : 409).json(result);
    }),
  );
  // ------------------------------------------------------------- approvals

  router.get(
    "/approvals",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const conversationId = typeof req.query.conversationId === "string" ? req.query.conversationId : undefined;
      res.json({ approvals: agent.listPendingRequests(conversationId).filter(r => agent.getConversation(r.conversation_id)?.owner_id === ctxOf(req).session!.ownerId) });
    }),
  );
  router.post(
    "/approvals/:requestId/respond",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const decision = typeof req.body?.decision === "string" ? req.body.decision : "";
      if (!["accept", "acceptForSession", "decline", "cancel"].includes(decision)) {
        res.status(400).json({ error: "bad_decision", message: t().http.tasks.badDecision });
        return;
      }
      const result = agent.respondToRequest(param(req, "requestId"), decision, req.body?.extra);
      res.status(result.ok ? 200 : 409).json(result);
    }),
  );
}
