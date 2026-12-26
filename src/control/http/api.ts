import express, { type Request, type Response, type NextFunction, type Router } from "express";
import { getUser } from "../auth/owner.js";
import { publicPayload } from "../auth/policy.js";
import type { AppContext } from "../context.js";
import { t } from "../i18n/index.js";
import { accountRoutes } from "./routes/account.js";
import { browserRoutes } from "./routes/browser.js";
import { camerasRoutes } from "./routes/cameras.js";
import { conversationsRoutes } from "./routes/conversations.js";
import { documentsRoutes } from "./routes/documents.js";
import { filesRoutes } from "./routes/files.js";
import { knowledgeRoutes } from "./routes/knowledge.js";
import { pagesRoutes } from "./routes/pages.js";
import { ctxOf } from "./routes/route.js";
import { settingsRoutes } from "./routes/settings.js";
import { systemRoutes } from "./routes/system.js";
import { taskBrowserRoutes } from "./routes/taskBrowser.js";
import { tasksRoutes } from "./routes/tasks.js";
import { vaultRoutes } from "./routes/vault.js";
import { voiceRoutes } from "./routes/voice.js";
import { workspaceRoutes } from "./routes/workspace.js";
import { UNSAFE_METHODS, guardUnsafe } from "./security.js";

/**
 * The control plane's HTTP API: who may call what is decided here, before any route;
 * the routes themselves are in ./routes, one file per area.
 */
export function createApiRouter(context: AppContext): Router {
  const router = express.Router();
  const { cfg, sessions, agent, db } = context;

  /**
   * Cross-origin access is granted to exactly two companion endpoints that the
   * control plane must call from a different origin: reading the companion
   * session and renewing it. Sandbox writes are never cross-origin enabled.
   */
  const companionCorsPaths = new Set(["/workspace/session", "/workspace/refresh"]);
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (!companionCorsPaths.has(req.path)) {
      next();
      return;
    }
    const origin = req.get("origin");
    if (origin && cfg.primaryOrigins.some((o) => o.replace(/\/+$/, "") === origin.replace(/\/+$/, ""))) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "content-type, x-client-platform, x-aio-locale");
      res.setHeader("Access-Control-Allow-Methods", req.path === "/workspace/refresh" ? "POST,OPTIONS" : "GET,OPTIONS");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });
  router.use((req, res, next) => {
    const ctx = ctxOf(req);
    if (!ctx.session) {
      next();
      return;
    }
    // CSRF; the companion origin relies on its Origin allowlist, as third-party sandbox UIs cannot send our header.
    if (UNSAFE_METHODS.has(req.method)) {
      // Companion renewal is invoked from the control-plane origin; it is the one
      // explicitly allowed cross-origin write and carries no user payload.
      const isCompanionRenew =
        req.path === "/workspace/refresh" &&
        ctx.kind === "workspace" &&
        Boolean(ctx.origin) &&
        cfg.primaryOrigins.some((o) => o.replace(/\/+$/, "") === (ctx.origin ?? "").replace(/\/+$/, ""));
      if (isCompanionRenew) {
        next();
        return;
      }
      const requireCsrf = ctx.kind === "primary";
      const result = guardUnsafe(cfg, ctx, req.get("x-csrf-token") ?? undefined, sessions, { requireCsrf });
      if (!result.ok) {
        res.status(result.status).json({ error: result.code, message: result.message });
        return;
      }
    }
    next();
  });
  // Identity-scoped ledger access. Shared sandbox surfaces remain trusted-user facilities.
  router.use((req, res, next) => {
    const ctx = ctxOf(req);
    if (!ctx.session) { next(); return; }
    const user = getUser(db, ctx.session.ownerId);
    if (!user) { res.status(401).json({ error: "unauthenticated" }); return; }
    const restricted = user.role !== "owner";
    const pathname = req.path.toLowerCase().replace(/\/+$/, "");
    const ownerPaths = ["/usage", "/analytics/report", "/settings", "/models", "/capabilities", "/sandbox/context", "/documents/provision", "/gadget/history"];
    if (restricted && ownerPaths.some(p => pathname === p || pathname.startsWith(p + "/"))) {
      res.status(403).json({ error: "forbidden", message: t().http.common.ownerOnly }); return;
    }
    const match = /^\/(conversations|tasks)\/([^/]+)/i.exec(req.path);
    if (match) {
      const id = decodeURIComponent(match[2]);
      const own = match[1].toLowerCase() === "tasks" ? context.tasks.belongsTo(id, user.id) : agent.getConversation(id)?.owner_id === user.id;
      if (!own) { res.status(404).json({ error: "not_found" }); return; }
    }
    const approval = /^\/approvals\/([^/]+)\/respond/i.exec(req.path);
    if (approval) {
      const row = db.prepare("SELECT c.owner_id FROM server_requests r JOIN conversations c ON c.id=r.conversation_id WHERE r.id=?").get(decodeURIComponent(approval[1])) as {owner_id:string}|undefined;
      if (row?.owner_id !== user.id) { res.status(404).json({ error: "not_found" }); return; }
    }
    if (restricted) {
      // What a member chose on its own key (/model-keys) is its own to see.
      const json = res.json.bind(res);
      if (!/^\/model-keys(\/|$)/.test(pathname)) res.json = (body: unknown) => json(publicPayload(body));
      // Legacy free-form conversations are owner-only; member execution always uses tasks.
      if (pathname === "/conversations" && req.method !== "GET") {
        res.status(403).json({ error: "forbidden", message: t().http.common.useMainChat }); return;
      }
    }
    next();
  });

  accountRoutes(router, context);
  systemRoutes(router, context);
  voiceRoutes(router, context);
  tasksRoutes(router, context);
  pagesRoutes(router, context);
  knowledgeRoutes(router, context);
  taskBrowserRoutes(router, context);
  vaultRoutes(router, context);
  conversationsRoutes(router, context);
  settingsRoutes(router, context);
  filesRoutes(router, context);
  documentsRoutes(router, context);
  camerasRoutes(router, context);
  workspaceRoutes(router, context);
  browserRoutes(router, context);
  return router;
}
