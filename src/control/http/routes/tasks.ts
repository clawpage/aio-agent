import type { Request, Router } from "express";
import { createHash } from "node:crypto";
import { TASK_FILTERS, type TaskFilter } from "../../../common/taskList.js";
import { TurnConflictError } from "../../codex/manager.js";
import type { AppContext } from "../../context.js";
import { requireWorkspaceFilePath } from "../../documents/paths.js";
import { loginTimezone } from "../../auth/loginTimezone.js";
import { browserOf, type SentFrom } from "../../envs/sentFrom.js";
import { t } from "../../i18n/index.js";
import { DailyLimitError } from "../../quota.js";
import { TaskCursorError } from "../../tasks/service.js";
import { ctxOf, param, asyncHandler, requireKind, requireSession, tracker } from "./route.js";
import { taskBrowserState } from "./taskBrowserState.js";

/** The main session: its feed, files, tasks and schedules. */
export function tasksRoutes(router: Router, context: AppContext): void {
  const { cfg } = context;
  const track = tracker(context);
  const { browserState } = taskBrowserState(context);

  router.get("/main", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const before = Number(req.query.before ?? Number.MAX_SAFE_INTEGER);
    const limit = Number(req.query.limit ?? 20);
    const page = context.tasks.list(Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER, ctxOf(req).session!.ownerId, Number.isSafeInteger(limit) && limit >= 1 && limit <= 20 ? limit : 20);
    // An account with nothing yet (a new one, above all) answers without asking the sandbox about tabs.
    const tasks = page.tasks.length ? page.tasks.map((await browserState(ctxOf(req).session!.ownerId)).decorate) : page.tasks;
    // A poll names the version it holds; an unchanged feed answers in a few bytes instead of the whole page.
    const body = { mode: "tasks", ...page, tasks };
    const version = createHash("sha256").update(JSON.stringify(body)).digest("base64url").slice(0, 22);
    res.setHeader("Cache-Control", "no-store");
    res.json(req.query.v === version ? { mode: "tasks", unchanged: true, version } : { ...body, version });
  }));
  // The files page: the main session's messages that hold files, one page at a time.
  router.get("/main/files", requireKind("primary"), requireSession, (req, res) => {
    const before = Number(req.query.before ?? Number.MAX_SAFE_INTEGER);
    res.setHeader("Cache-Control", "no-store");
    res.json(context.tasks.files(ctxOf(req).session!.ownerId, Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER));
  });
  // The task list: counts by status, then one filtered page at a time (keyset cursor).
  router.get("/tasks", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const filter = String(req.query.filter ?? "all") as TaskFilter;
    const query = typeof req.query.q === "string" ? req.query.q : "";
    const cursor = typeof req.query.cursor === "string" && req.query.cursor ? req.query.cursor : null;
    if (!TASK_FILTERS.includes(filter) || query.length > 200) {
      res.status(400).json({ error: "bad_request", message: t().http.tasks.badFilter });
      return;
    }
    const { asking, decorate } = await browserState(ctxOf(req).session!.ownerId);
    try {
      const page = context.tasks.page({ userId: ctxOf(req).session!.ownerId, filter, query, cursor, limit: Number(req.query.limit ?? 30) || 30, asking });
      res.setHeader("Cache-Control", "no-store");
      res.json({ ...page, tasks: page.tasks.map(decorate) });
    } catch (err) {
      if (!(err instanceof TaskCursorError)) throw err;
      res.status(400).json({ error: "bad_request", message: err.message });
    }
  }));
  /** The device a message was sent from, as its console says: a linked one by its link, a browser by its user agent; and its system time zone. */
  const sentFrom = (req: Request, device: unknown, zone: unknown): SentFrom | null => {
    const platform = req.get("x-client-platform");
    if (!platform) return null;
    const timeZone = loginTimezone(zone) ?? undefined;
    if (platform === "web" || platform === "pwa") return { platform, timeZone, browser: browserOf(req.get("user-agent") ?? "") };
    return { platform, timeZone, ...context.deviceLinks?.sender(ctxOf(req).session!.ownerId, device, platform) };
  };
  router.post("/tasks", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    try {
      const b = req.body ?? {};
      if (typeof b.text !== "string" || typeof b.clientMessageId !== "string") throw new Error(t().http.tasks.badMessage);
      const attachments = Array.isArray(b.attachments) ? b.attachments.map((a: {path?:unknown;kind?:unknown;name?:unknown}) => {
        if (!a || typeof a.path !== "string") throw new Error(t().http.tasks.badAttachment);
        const checked = requireWorkspaceFilePath(a.path, cfg.sandbox.containerWorkspaceDir);
        if (!checked.ok) throw new Error(checked.message);
        return { path: checked.path, kind: a.kind === "image" ? "image" as const : "file" as const, name: typeof a.name === "string" ? a.name : "" };
      }) : [];
      const result = context.tasks.submit({ userId: ctxOf(req).session!.ownerId, text: b.text, clientMessageId: b.clientMessageId, attachments, relatedTaskId: typeof b.relatedTaskId === "string" ? b.relatedTaskId : null, locale: typeof b.locale === "string" ? b.locale : null, from: sentFrom(req, b.device, b.timeZone) });
      if (!result.duplicate) track(req, "task_submit", { attachments: attachments.length, images: attachments.filter((a: { kind: string }) => a.kind === "image").length, reference: typeof b.relatedTaskId === "string" });
      res.status(result.duplicate ? 200 : 202).json(result);
    } catch (err) {
      if (err instanceof DailyLimitError) { res.status(429).json({ error: "daily_limit", message: err.message, resetsAt: err.resetsAt }); return; }
      res.status(err instanceof TurnConflictError ? 409 : 400).json({ error: "task_submit_failed", message: err instanceof Error ? err.message : t().http.tasks.submitFailed });
    }
  }));
  router.post("/tasks/:id/stop", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    try { await context.tasks.stop(param(req, "id")); track(req, "task_stop"); res.json({ ok: true }); }
    catch (err) { res.status(409).json({ error: "stop_failed", message: err instanceof Error ? err.message : t().http.tasks.stopFailed }); }
  }));
  router.post("/tasks/:id/archive", requireKind("primary"), requireSession, (req, res) => {
    const id = param(req, "id");
    if (!context.tasks.belongsTo(id, ctxOf(req).session!.ownerId)) { res.status(404).json({ error: "not_found" }); return; }
    try { context.tasks.archive(id); track(req, "task_archive"); res.json({ ok: true }); }
    catch (err) { res.status(409).json({ error: "archive_refused", message: err instanceof Error ? err.message : t().http.tasks.archiveFailed }); }
  });
  router.post("/tasks/:id/retry-planning", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    try { context.tasks.retryPlanning(param(req, "id")); track(req, "task_retry"); res.json({ ok: true }); }
    catch (err) { res.status(409).json({ error: "retry_refused", message: err instanceof Error ? err.message : t().http.tasks.retryRefused }); }
  }));
  // Scheduled and recurring tasks: created by asking in the main session, managed here.
  // A schedule that is not the account's is not found, whatever the service would say about it.
  const ownSchedule = (req: Request): boolean => context.tasks.listSchedules(ctxOf(req).session!.ownerId).some((s) => s.id === param(req, "id"));
  router.get("/schedules", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ schedules: context.tasks.listSchedules(ctxOf(req).session!.ownerId) });
  }));
  // Edit a schedule from the page: any of title, instruction, schedule (the whole new rule), needsBrowser, condition (null removes it).
  router.patch("/schedules/:id", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (!ownSchedule(req)) { res.status(404).json({ error: "schedule_refused", message: t().http.tasks.scheduleNotFound }); return; }
    const changed = context.tasks.updateScheduleFor(ctxOf(req).session!.ownerId, { id: param(req, "id"), title: body.title, instruction: body.instruction, schedule: body.schedule, needsBrowser: body.needsBrowser, condition: body.condition });
    if (changed.ok) { track(req, "schedule_edit"); res.json({ message: changed.message, schedule: changed.schedule }); return; }
    res.status(409).json({ error: "schedule_refused", message: changed.error });
  }));
  router.post("/schedules/:id/:action", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const action = param(req, "action");
    const userId = ctxOf(req).session!.ownerId;
    if (!ownSchedule(req)) { res.status(404).json({ error: "schedule_refused", message: t().http.tasks.scheduleNotFound }); return; }
    try {
      if (action === "run") { res.json(context.tasks.runScheduleNow(param(req, "id"), userId)); track(req, "schedule_action", { action }); return; }
      if (action !== "pause" && action !== "resume" && action !== "cancel") { res.status(404).json({ error: "not_found" }); return; }
      res.json(context.tasks.changeSchedule(param(req, "id"), userId, action));
      track(req, "schedule_action", { action });
    } catch (err) {
      res.status(409).json({ error: "schedule_refused", message: err instanceof Error ? err.message : t().http.tasks.actionFailed });
    }
  }));
  // One of the account's tasks, for a console address that names it (`/u/<name>/tasks/<id>`).
  router.get("/tasks/:id", requireKind("primary"), requireSession, (req, res) => {
    const id = param(req, "id");
    const row = context.tasks.belongsTo(id, ctxOf(req).session!.ownerId) ? context.tasks.get(id) : null;
    if (!row) { res.status(404).json({ error: "not_found" }); return; }
    res.setHeader("Cache-Control", "no-store");
    res.json({ task: context.tasks.view(row) });
  });
}
