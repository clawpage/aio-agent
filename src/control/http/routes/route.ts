import type { Request, Response, NextFunction } from "express";
import { accountHost } from "../../auth/workspaceHost.js";
import type { AppContext } from "../../context.js";
import { t } from "../../i18n/index.js";
import type { HostKind, RequestContext } from "../security.js";

/** What every group of API routes is built from. */
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      paCtx?: RequestContext;
      paRawBody?: string;
    }
  }
}

export type Handler = (req: Request, res: Response, ctx: RequestContext) => Promise<void> | void;

export function ctxOf(req: Request): RequestContext {
  return req.paCtx as RequestContext;
}

/** Express 5 types route params as string | string[]; normalize to a single string. */
export function param(req: Request, name: string): string {
  const value = (req.params as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}

export const asyncHandler =
  (fn: Handler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      try {
        await fn(req, res, ctxOf(req));
      } catch (err) {
        next(err);
      }
    })();
  };

export function requireKind(kind: HostKind) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ctx = ctxOf(req);
    if (ctx.kind !== kind) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    next();
  };
}

export function requireSession(req: Request, res: Response, next: NextFunction): void {
  const ctx = ctxOf(req);
  if (!ctx.session) {
    res.status(401).json({ error: "unauthenticated", message: t().http.common.signInFirst });
    return;
  }
  next();
}

export function workspaceOrigin(ctx: RequestContext, cfg: AppContext["cfg"]): string {
  if (cfg.workspaceAccountHosts && ctx.session && ctx.hostname === cfg.primaryHost) {
    return `https://${accountHost(cfg.workspaceAccountHosts, ctx.session.ownerId)}`;
  }
  if (ctx.hostname === cfg.workspaceHost.toLowerCase()) {
    return `${ctx.secure ? "https" : "http"}://${cfg.workspaceHost}`;
  }
  if (ctx.hostname === "127.0.0.1" || ctx.hostname === "localhost" || ctx.hostname === "[::1]") {
    return `http://127.0.0.1:${cfg.port}`;
  }
  return `https://${cfg.workspaceHost}`;
}

/** Records a product analytics event for the request's account (see src/control/analytics.ts). */
export const tracker = (context: AppContext) => (req: Request, name: string, props?: Record<string, unknown>, userId?: string) =>
  context.analytics?.track(name, { userId: userId ?? ctxOf(req).session?.ownerId ?? null, platform: req.get("x-client-platform"), props });
