import type { Request, Response, Router } from "express";
import { getUser } from "../../auth/owner.js";
import { serializeCookie } from "../../auth/sessions.js";
import { AiError } from "../../clawpageAi.js";
import { DataError, SANDBOX_SIGN_IN_MS, type Visitor } from "../../clawpages.js";
import type { AppContext } from "../../context.js";
import { DecisionError, decisionInput } from "../../decision.js";
import { DocumentError, WEB_FETCH_LIMITS, type WebFetchRequest } from "../../documents/service.js";
import { pageIdentity } from "../../profile.js";
import { SHARE_NAME, aiInput, parseJsonAnswer } from "../../share.js";
import { ctxOf, requireKind, requireSession, tracker } from "./route.js";

const FETCH_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);

/** Headers a widget's request may not set: the ones that say who is asking or how the bytes travel. */
const FETCH_HEADERS_DROPPED = /^(host|cookie|content-length|connection|transfer-encoding|proxy-.*|te|upgrade|expect)$/i;

/** A widget's web request, checked; a string says what is wrong with it. */
export function webFetchSpec(body: Record<string, unknown> | undefined): WebFetchRequest | string {
  const url = typeof body?.url === "string" ? body.url : "";
  if (!/^https?:\/\//i.test(url) || url.length > 4096) return "url must be an http(s) address";
  const method = typeof body?.method === "string" ? body.method.toUpperCase() : "GET";
  if (!FETCH_METHODS.has(method)) return `method is one of ${[...FETCH_METHODS].join(", ")}`;
  const headers: Record<string, string> = {};
  const given = body?.headers ?? {};
  if (typeof given !== "object" || given === null || Array.isArray(given) || Object.keys(given).length > 30) return "headers is an object of at most 30 text values";
  for (const [k, v] of Object.entries(given)) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(k) || typeof v !== "string" || v.length > 8192 || /[\r\n]/.test(v)) return `invalid header: ${k.slice(0, 64)}`;
    if (!FETCH_HEADERS_DROPPED.test(k)) headers[k] = v;
  }
  const raw = body?.body;
  if (raw !== undefined && raw !== null && typeof raw !== "string") return "body is text (JSON.stringify an object first)";
  if (typeof raw === "string" && raw.length > WEB_FETCH_LIMITS.body) return `body is at most ${WEB_FETCH_LIMITS.body / 1024} KB`;
  return { url, method, headers, body: typeof raw === "string" && method !== "GET" && method !== "HEAD" ? raw : null };
}

/** Clawpages, the widgets framed in messages, and signing in to a page with an account of this site. */
export function pagesRoutes(router: Router, context: AppContext): void {
  const { db } = context;
  const track = tracker(context);

  // Clawpages: the account's published pages and their data, managed from the console as the owner.
  const clawpages = (req: Request, res: Response, run: (userId: string, page: string, share: NonNullable<AppContext["share"]>) => unknown) => {
    const share = context.share;
    const page = String(req.params.page ?? "");
    if (!share?.data) { res.status(404).json({ error: "not_found", message: "Clawpages are not enabled" }); return; }
    if (!SHARE_NAME.test(page)) { res.status(400).json({ error: "bad_request", message: "Invalid page name" }); return; }
    res.setHeader("Cache-Control", "no-store");
    try {
      const out = run(ctxOf(req).session!.ownerId, page, share);
      if (out === undefined) res.status(204).end(); else res.json(out);
    } catch (err) {
      if (!(err instanceof DataError)) throw err;
      res.status(err.status).json({ error: err.code, message: err.message });
    }
  };
  const owner = { owner: true };
  // ------------------------------------------------------------ widgets
  // The console relays what a widget framed in a message may ask (widgets.ts): answers from
  // this account's AI and web requests made from its sandbox, both counted and limited per account.
  router.get("/widgets", requireKind("primary"), requireSession, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ widgets: context.share?.widgets?.list(ctxOf(req).session!.ownerId) ?? [] });
  });
  const widgetCall = (req: Request, res: Response, kind: "ai" | "decide" | "fetch", perMinute: number) => {
    const userId = ctxOf(req).session!.ownerId;
    const name = String(req.body?.name ?? "");
    const widgets = context.share?.widgets;
    res.setHeader("Cache-Control", "no-store");
    if (!widgets || !widgets.get(userId, name)) { res.status(404).json({ error: "WIDGET_NOT_FOUND", message: "The widget does not exist" }); return null; }
    if (!widgets.allow(userId, kind, perMinute)) { res.status(429).json({ error: "RATE_LIMITED", message: "Too many requests; try again in a minute" }); return null; }
    return { userId, widget: widgets.get(userId, name)! };
  };
  router.post("/widgets/ai", requireKind("primary"), requireSession, async (req, res) => {
    const call = widgetCall(req, res, "ai", 20);
    if (!call) return;
    const ai = context.share?.ai;
    if (!ai) { res.status(503).json({ error: "AI_UNAVAILABLE", message: "This deployment offers no AI answers" }); return; }
    try {
      const ask = aiInput({ ...req.body, prompt: undefined });
      const extra = typeof req.body?.system === "string" ? req.body.system.trim().slice(0, 32 * 1024) : "";
      const system = [
        `You answer requests from "${call.widget.title}", a widget in this person's own Clawpage Agent console, for them, on their own AI.`,
        "You have no tools: you cannot browse, run code, look anything up or remember earlier requests; everything you know is in this prompt and the messages.",
        "Answer only what the widget asks, in the language its instructions or the person's text call for.",
        ...(ask.json ? ["Reply with exactly one JSON object and nothing else: no code fences, no text before or after it."] : []),
        ...(extra ? ["", "The widget's instructions:", "", extra] : []),
      ].join("\n");
      const answer = await ai.answer(call.userId, { system, messages: ask.messages, effort: ask.effort });
      res.json({ text: answer.text, ...(ask.json ? { json: parseJsonAnswer(answer.text) } : {}) });
    } catch (err) {
      if (err instanceof DataError || err instanceof AiError) res.status(err.status).json({ error: err.code, message: err.message });
      else res.status(500).json({ error: "AI_FAILED", message: "The request failed" });
    }
  });
  // Jev's choice among the options a widget lists, recorded against this account like its executors' decisions.
  router.post("/widgets/decide", requireKind("primary"), requireSession, async (req, res) => {
    const call = widgetCall(req, res, "decide", 30);
    if (!call) return;
    const decision = context.share?.decision;
    if (!decision?.enabled) { res.status(503).json({ error: "AI_UNAVAILABLE", message: "This deployment offers no decisions" }); return; }
    try {
      res.json(await decision.decide(call.userId, decisionInput(req.body ?? {})));
    } catch (err) {
      if (err instanceof DecisionError) res.status(err.code === "INVALID_INPUT" ? 400 : err.code === "DECIDE_TIMEOUT" ? 504 : 502).json({ error: err.code, message: err.message });
      else res.status(500).json({ error: "DECIDE_FAILED", message: "The request failed" });
    }
  });
  router.post("/widgets/fetch", requireKind("primary"), requireSession, async (req, res) => {
    const spec = webFetchSpec(req.body);
    if (typeof spec === "string") { res.status(400).json({ error: "INVALID_REQUEST", message: spec }); return; }
    if (!widgetCall(req, res, "fetch", 60)) return;
    try {
      res.json(await context.documents.webFetch(spec));
    } catch (err) {
      const status = err instanceof DocumentError ? err.status : 502;
      res.status(status).json({ error: status === 403 ? "BLOCKED" : "FETCH_FAILED", message: err instanceof Error ? err.message : "The address could not be fetched" });
    }
  });
  router.get("/clawpages", requireKind("primary"), requireSession, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ pages: context.share?.data ? context.share.list(ctxOf(req).session!.ownerId) : [] });
  });
  // An owner link: the page with a token in its fragment that lets this account's owner read and write every table, for a while.
  router.post("/clawpages/:page/open", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    if (!share.exists(userId, page)) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
    track(req, "clawpage_open", {});
    return { url: `${share.pageUrl(userId, page)}#cp=${encodeURIComponent(share.data!.ownerToken(userId, page))}` };
  }));
  // A page's cover: only a picture (checked by its bytes), kept long when the address names its version.
  router.get("/clawpages/:page/cover", requireKind("primary"), requireSession, (req, res) => {
    const page = String(req.params.page ?? "");
    const cover = SHARE_NAME.test(page) ? context.share?.cover(ctxOf(req).session!.ownerId, page) : null;
    if (!cover) { res.status(404).setHeader("Cache-Control", "no-store"); res.json({ error: "not_found", message: "No cover" }); return; }
    res.set({
      "Content-Type": cover.type, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'",
      "Cache-Control": req.query.v === String(cover.at) ? "private, max-age=31536000, immutable" : "private, no-cache",
    });
    res.send(cover.data);
  });
  // Offline: the page answers nobody but its owner here (its files, data and history stay); online again on request.
  router.patch("/clawpages/:page", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    if (typeof req.body?.offline !== "boolean") throw new DataError(400, "INVALID_INPUT", "Send {offline: true} or {offline: false}");
    return share.setOffline(userId, page, req.body.offline);
  }));
  router.delete("/clawpages/:page", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    if (!share.remove(userId, page)) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
    return undefined;
  }));
  // Collaborators: other people's agents the owner lets maintain a page; a new one's token is shown once, in its invitation.
  router.get("/clawpages/:page/collaborators", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    if (!share.exists(userId, page)) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
    return { collaborators: share.data!.collaborators(userId, page) };
  }));
  router.post("/clawpages/:page/collaborators", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    track(req, "clawpage_invite", {});
    return share.invite(userId, page, req.body?.label);
  }));
  router.delete("/clawpages/:page/collaborators/:id", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    if (!share.data!.removeCollaborator(userId, page, String(req.params.id))) throw new DataError(404, "COLLABORATOR_NOT_FOUND", "No such collaborator");
    return undefined;
  }));
  // Earlier versions: what publishes replaced, and making one of them the live page again (files only; the data stays).
  router.get("/clawpages/:page/versions", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    const versions = share.versions(userId, page);
    if (!versions) throw new DataError(404, "PAGE_NOT_FOUND", "The page does not exist");
    return { versions };
  }));
  router.post("/clawpages/:page/versions/:at/restore", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    const restored = share.restore(userId, page, String(req.params.at));
    track(req, "clawpage_restore", {});
    return restored;
  }));
  router.get("/clawpages/:page/tables/:table", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) =>
    share.data!.list(userId, page, String(req.params.table), owner, { limit: req.query.limit, after: req.query.after })));
  router.get("/clawpages/:page/tables/:table/export", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    const table = String(req.params.table);
    res.setHeader("Content-Disposition", `attachment; filename="${page}-${table}.json"`);
    return share.data!.exportTable(userId, page, table);
  }));
  router.patch("/clawpages/:page/tables/:table", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) =>
    share.data!.setPermission(userId, page, String(req.params.table), req.body?.permission)));
  router.delete("/clawpages/:page/tables/:table", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    if (!share.data!.dropTable(userId, page, String(req.params.table))) throw new DataError(404, "TABLE_NOT_FOUND", "The table does not exist");
    return undefined;
  }));
  router.delete("/clawpages/:page/tables/:table/records/:key", requireKind("primary"), requireSession, (req, res) => clawpages(req, res, (userId, page, share) => {
    if (!share.data!.remove(userId, page, String(req.params.table), String(req.params.key), owner)) throw new DataError(404, "RECORD_NOT_FOUND", "The record does not exist");
    return undefined;
  }));
  // Signing in to a clawpage (a page or mini app any account published): the page sends its visitor here (`.auth/sign-in`);
  // the person is asked once per page whether it may know who they are and use their AI, then goes back with a visitor
  // token in the page address's fragment, which only that page receives. Asked again silently, it only answers.
  const ssoPage = (req: Request): { userId: string; page: string; title: string; url: string } | null => {
    const share = context.share;
    const owner = typeof req.query.owner === "string" ? req.query.owner : typeof req.body?.owner === "string" ? req.body.owner : "";
    const page = typeof req.query.page === "string" ? req.query.page : typeof req.body?.page === "string" ? req.body.page : "";
    const userId = share?.data && /^[A-Za-z0-9_-]{2,40}$/.test(owner) ? share.userIdOf(owner) : null;
    const facts = userId ? share!.page(userId, page) : null;
    return facts && !facts.offlineAt ? { userId: userId!, page, title: facts.title, url: facts.url } : null;
  };
  // A page learns an account's public id and nickname only (src/control/profile.ts), never its username, email or account id.
  const visitorOf = (userId: string): Visitor => {
    const identity = pageIdentity(db, userId);
    if (!identity) throw new Error("the account has no public id");
    return identity;
  };
  // The account's own sandbox browser (signed in by `aio-share sign-in`): it may sign in to the account's own pages,
  // and to pages the account already allowed; nothing else of the console. Anything else asks a real sign-in.
  const SANDBOX_SSO_COOKIE = "pa_sandbox_sso";
  const sandboxAccount = (req: Request): string | null => {
    const token = ctxOf(req).cookies[SANDBOX_SSO_COOKIE];
    return token ? context.share?.data?.sandboxAccount(token, "cookie") ?? null : null;
  };
  router.get("/clawpage-sso/authorize", requireKind("primary"), (req, res) => {
    const target = ssoPage(req);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!target) { res.status(404).json({ error: "PAGE_NOT_FOUND", message: "The page does not exist" }); return; }
    const share = context.share!;
    const session = ctxOf(req).session;
    const sandbox = session ? null : sandboxAccount(req);
    if (sandbox && getUser(db, sandbox) && (sandbox === target.userId || share.data!.granted(target.userId, target.page, visitorOf(sandbox).id))) {
      const visitor = visitorOf(sandbox);
      share.data!.grant(target.userId, target.page, visitor, sandbox);
      res.redirect(303, share.returnUrl(target.userId, target.page, req.query.return, share.data!.visitorToken(target.userId, target.page, visitor)));
      return;
    }
    if (session && share.data!.granted(target.userId, target.page, visitorOf(session.ownerId).id)) {
      const visitor = visitorOf(session.ownerId);
      share.data!.grant(target.userId, target.page, visitor, session.ownerId);
      res.redirect(303, share.returnUrl(target.userId, target.page, req.query.return, share.data!.visitorToken(target.userId, target.page, visitor)));
      return;
    }
    if (req.query.silent === "1") { res.redirect(303, share.returnUrl(target.userId, target.page, req.query.return, "none")); return; }
    const params = new URLSearchParams({ owner: String(req.query.owner), page: target.page, return: typeof req.query.return === "string" ? req.query.return : "" });
    res.redirect(303, `/clawpage-sso?${params}`);
  });
  // The link `aio-share sign-in` gives the sandbox: keeps the sign-in in that browser, then opens the page signed in.
  router.get("/clawpage-sso/sandbox", requireKind("primary"), (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const share = context.share;
    const userId = share?.data && typeof req.query.ticket === "string" ? share.data.sandboxAccount(req.query.ticket, "ticket") : null;
    const page = typeof req.query.page === "string" ? req.query.page : "";
    if (!userId || !getUser(db, userId)) { res.status(403).json({ error: "SIGN_IN_LINK_EXPIRED", message: "The sign-in link has expired; get a new one" }); return; }
    if (!share!.page(userId, page)) { res.status(404).json({ error: "PAGE_NOT_FOUND", message: "The page does not exist" }); return; }
    const visitor = visitorOf(userId);
    share!.data!.grant(userId, page, visitor, userId);
    res.setHeader("Set-Cookie", serializeCookie({ name: SANDBOX_SSO_COOKIE, value: share!.data!.sandboxToken(userId, "cookie"), httpOnly: true, secure: ctxOf(req).secure,
      sameSite: "Lax", path: "/api/clawpage-sso", maxAgeSeconds: SANDBOX_SIGN_IN_MS / 1000 }));
    res.redirect(303, share!.returnUrl(userId, page, req.query.return, share!.data!.visitorToken(userId, page, visitor)));
  });
  // What the sign-in page shows: the page, and (signed in) who would be signed in to it.
  router.get("/clawpage-sso/page", requireKind("primary"), (req, res) => {
    const target = ssoPage(req);
    res.setHeader("Cache-Control", "no-store");
    if (!target) { res.status(404).json({ error: "PAGE_NOT_FOUND", message: "The page does not exist" }); return; }
    const session = ctxOf(req).session;
    const share = context.share!;
    res.json({ title: target.title, owner: share.usernameOf(target.userId), url: target.url, cancelUrl: share.returnUrl(target.userId, target.page, req.query.return, "denied"),
      account: session ? visitorOf(session.ownerId) : null });
  });
  router.post("/clawpage-sso/grant", requireKind("primary"), requireSession, (req, res) => {
    const target = ssoPage(req);
    res.setHeader("Cache-Control", "no-store");
    if (!target) { res.status(404).json({ error: "PAGE_NOT_FOUND", message: "The page does not exist" }); return; }
    const share = context.share!;
    const visitor = visitorOf(ctxOf(req).session!.ownerId);
    share.data!.grant(target.userId, target.page, visitor, ctxOf(req).session!.ownerId);
    track(req, "clawpage_sign_in", {});
    res.json({ url: share.returnUrl(target.userId, target.page, req.body?.return, share.data!.visitorToken(target.userId, target.page, visitor)) });
  });
}
