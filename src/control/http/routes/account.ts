import type { Request, Response, Router } from "express";
import { CLIENT_EVENTS } from "../../../common/analytics.js";
import { MIN_PASSWORD } from "../../../common/password.js";
import { consumeAccountCode, verifyAccountCode } from "../../auth/accountCode.js";
import { appleRouter } from "../../auth/appleRoutes.js";
import { refusedOutsideApp, registrationClosedHere } from "../../auth/appOnly.js";
import { AUTOMATION_NOTICE } from "../../auth/automationNotice.js";
import { emailTaken, normalizeEmail, visibleEmail } from "../../auth/email.js";
import { googleRouter } from "../../auth/googleRoutes.js";
import { RegisterError, registerWithInvite, registrationRequiresInvite } from "../../auth/invites.js";
import { followLoginTimezone } from "../../auth/loginTimezone.js";
import { BOOTSTRAP_USERNAME, authenticateUser, getUser } from "../../auth/owner.js";
import { hashPassword } from "../../auth/passwords.js";
import { isMember } from "../../auth/policy.js";
import { COOKIE_NAMES, clearSessionCookies, sessionCookies } from "../../auth/sessions.js";
import { isSuspended } from "../../auth/suspension.js";
import type { AppContext } from "../../context.js";
import { audit } from "../../db.js";
import { feedbackOf, feedbackQueue, setFeedback } from "../../feedback.js";
import { t } from "../../i18n/index.js";
import { isLocale } from "../../locale.js";
import { isOwnProvider, OwnModelError } from "../../ownModels.js";
import { ProfileError, finishOnboarding, onboardingPending, readProfile, saveProfile, syncProfileMemory, warmNewAccount } from "../../profile.js";
import { createSupportRequest, reviewSupportRequest, supportQueue, SupportError } from "../../support.js";
import { usageReport } from "../../usage.js";
import { type RequestContext, originAllowed } from "../security.js";
import { ctxOf, param, asyncHandler, requireKind, requireSession, tracker } from "./route.js";

/** Signing in and out, registering, the account's own settings, and what it reports: support requests, feedback, product events. */
export function accountRoutes(router: Router, context: AppContext): void {
  const { cfg, sessions, limiter, db, log } = context;
  const track = tracker(context);

  // ------------------------------------------------------------------ auth
  // Public requests need a same-site Origin even without a signed-in session.
  // The bounded IP bucket is transient and does not write contact/IP data to logs.
  const publicRequests = new Map<string, { since: number; count: number }>();
  router.post('/support/requests', requireKind('primary'), asyncHandler(async (req, res) => {
    const ctx = ctxOf(req);
    if (!ctx.origin || !originAllowed(cfg, ctx.kind, ctx.origin)) { res.status(403).json({error:'origin_denied'}); return; }
    if (!ctx.session) {
      const now = Date.now();
      for (const [key, value] of publicRequests) if (now - value.since > 3600000) publicRequests.delete(key);
      const bucket = publicRequests.get(ctx.ip) ?? {since: now, count: 0};
      if (bucket.count >= 4 || publicRequests.size >= 1000 && !publicRequests.has(ctx.ip)) { res.status(429).json({error:'rate_limited',message:t().http.common.tooFrequent}); return; }
      bucket.count++; publicRequests.set(ctx.ip, bucket);
    }
    try {
      const userId = ctx.session?.ownerId ?? null;
      const taskDb = req.body?.kind === 'content' && userId && context.runtimeForUser ? (await context.runtimeForUser(userId)).db : db;
      if (ctx.session && !sessions.isLive(ctx.session.id)) { res.status(401).json({error:'unauthenticated'}); return; }
      const id = createSupportRequest(db, userId, req.body ?? {}, Date.now(), taskDb);
      track(req, "support_request", { kind: req.body?.kind });
      res.status(201).json({id});
    } catch (err) {
      if (!(err instanceof SupportError)) throw err;
      res.status(err.status).json({error:err.code,message:err.message});
    }
  }));
  // 👍 / 👎 on an AI reply (src/control/feedback.ts): the account's own votes, and setting one.
  router.get('/support/feedback', requireKind('primary'), requireSession, (req, res) => {
    res.setHeader('Cache-Control','no-store'); res.json({ratings: feedbackOf(db, ctxOf(req).session!.ownerId)});
  });
  router.put('/support/feedback/:task', requireKind('primary'), requireSession, asyncHandler(async (req, res) => {
    const userId = ctxOf(req).session!.ownerId;
    try {
      const taskDb = context.runtimeForUser ? (await context.runtimeForUser(userId)).db : db;
      const rating = setFeedback(db, userId, param(req, 'task'), req.body ?? {}, taskDb);
      if (rating) track(req, 'message_feedback', { rating, note: Boolean(typeof req.body?.note === 'string' && req.body.note.trim()) });
      res.json({rating});
    } catch (err) {
      if (!(err instanceof SupportError)) throw err;
      res.status(err.status).json({error:err.code,message:err.message});
    }
  }));
  router.get('/settings/support/feedback', requireKind('primary'), requireSession, (_req, res) => {
    res.setHeader('Cache-Control','no-store'); res.json({feedback: feedbackQueue(db)});
  });
  router.get('/settings/support', requireKind('primary'), requireSession, (_req, res) => {
    res.setHeader('Cache-Control','no-store'); res.json({requests:supportQueue(db)});
  });
  router.post('/settings/support/:id/review', requireKind('primary'), requireSession, (req, res) => {
    try { reviewSupportRequest(db, param(req,'id'), req.body?.decision); res.json({ok:true}); }
    catch (err) { if (!(err instanceof SupportError)) throw err; res.status(err.status).json({error:err.code,message:err.message}); }
  });
  router.use("/auth/google", googleRouter(context));
  router.use("/auth/apple", appleRouter(context));
  // Events the console reports (src/common/analytics.ts). Signed out, only the sign-in page's view is
  // accepted, from this site and at most a few per address per hour; signed in, a few hundred per account.
  const reported = new Map<string, { since: number; count: number }>();
  router.post('/analytics', requireKind('primary'), (req, res) => {
    const ctx = ctxOf(req);
    const name = req.body?.name;
    if (!(CLIENT_EVENTS as readonly string[]).includes(name) || (!ctx.session && name !== 'auth_view')) { res.status(400).json({ error: 'bad_event' }); return; }
    if (!ctx.session && (!ctx.origin || !originAllowed(cfg, ctx.kind, ctx.origin))) { res.status(403).json({ error: 'origin_denied' }); return; }
    const now = Date.now(), key = ctx.session?.ownerId ?? `ip:${ctx.ip}`, limit = ctx.session ? 300 : 30;
    for (const [k, v] of reported) if (now - v.since > 3600000) reported.delete(k);
    const bucket = reported.get(key) ?? { since: now, count: 0 };
    if (bucket.count >= limit || (reported.size >= 5000 && !reported.has(key))) { res.status(429).json({ error: 'rate_limited' }); return; }
    bucket.count++; reported.set(key, bucket);
    // The zone an opened console reports moves the account's clock, as at sign-in, and stays out of the event.
    const { timeZone, ...props } = (req.body?.props ?? {}) as Record<string, unknown>;
    if (name === "app_open" && ctx.session) followLoginTimezone(context, ctx.session.ownerId, timeZone);
    track(req, name, props);
    res.status(204).end();
  });
  router.get('/analytics/report', requireKind('primary'), requireSession, (req, res) => {
    const days = req.query.days === undefined ? 30 : Number(req.query.days);
    if (![7,30,90].includes(days)) { res.status(400).json({error:'invalid_days',message:t().http.common.badDays}); return; }
    if (!context.analytics) { res.status(404).json({ error: 'not_found' }); return; }
    res.setHeader('Cache-Control','no-store');
    res.json(context.analytics.report(cfg, days));
  });
  router.get('/usage', requireKind('primary'), requireSession, asyncHandler(async (req, res) => {
    const days = req.query.days === undefined ? 30 : Number(req.query.days);
    if (![7,30,90].includes(days)) { res.status(400).json({error:'invalid_days',message:t().http.common.badDays}); return; }
    res.setHeader('Cache-Control','no-store');
    res.json(usageReport(db,cfg,days));
  }));
  router.post(
    "/auth/login",
    requireKind("primary"),
    asyncHandler(async (req, res, ctx) => {
      // Login is unauthenticated, so it cannot rely on the session-bound CSRF
      // check above; validate Origin explicitly to block cross-site logins.
      if (!ctx.origin || !originAllowed(cfg, "primary", ctx.origin)) {
        res.status(403).json({ error: "origin_denied", message: t().http.common.originDenied });
        return;
      }
      const state = limiter.state(ctx.ip);
      if (state.locked) {
        res.status(429).json({
          error: "rate_limited",
          message: t().http.auth.retryIn(Math.ceil(state.retryAfterMs / 60000)),
        });
        return;
      }
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      if (!password) {
        res.status(400).json({ error: "password_required", message: t().http.auth.passwordRequired });
        return;
      }
      // An account signs in with its email; accounts from before email also with their username.
      const given = typeof req.body?.email === "string" ? req.body.email : req.body?.username;
      const identifier = typeof given === "string" && given.trim() ? given.trim() : BOOTSTRAP_USERNAME;
      const owner = await authenticateUser(db, identifier, password);
      if (!owner) {
        const after = limiter.recordFailure(ctx.ip);
        audit(db, "login_failed", `failures=${after.failures}`, ctx.ip);
        track(req, "login_failed", { method: "password" });
        res.status(401).json({
          error: "invalid_credentials",
          message: after.locked ? t().http.auth.locked : t().http.auth.wrongPassword,
        });
        return;
      }
      if (isSuspended(db, owner.id)) {
        audit(db, "login_suspended", owner.username, ctx.ip);
        res.status(403).json({ error: "account_suspended", message: t().http.auth.accountSuspended });
        return;
      }
      limiter.recordSuccess(ctx.ip);
      const { session, token, csrfToken } = sessions.create(owner.id, "primary", {
        ip: ctx.ip,
        userAgent: req.get("user-agent") ?? undefined,
      });
      res.setHeader("Set-Cookie", sessionCookies("primary", token, csrfToken, { secure: ctx.secure, ttlMs: cfg.sessionTtlMs }));
      audit(db, "login_ok", owner.username, ctx.ip);
      track(req, "login", { method: "password", with: identifier.includes("@") ? "email" : "username" }, owner.id);
      log.info("user logged in", { ip: ctx.ip });
      followLoginTimezone(context, owner.id, req.body?.timeZone);
      res.json({ ok: true, username: owner.username, role: owner.role, expiresAt: session.expiresAt });
    }),
  );
  // Self-registration needs an invite once enough accounts are active; it may be open in the phone apps only.
  router.post(
    "/auth/register",
    requireKind("primary"),
    asyncHandler(async (req, res, ctx) => {
      // Unauthenticated like login: no session-bound CSRF, so check Origin explicitly.
      if (!ctx.origin || !originAllowed(cfg, "primary", ctx.origin)) {
        res.status(403).json({ error: "origin_denied", message: t().http.common.originDenied });
        return;
      }
      if (refusedOutsideApp(cfg, req, res)) return;
      const state = limiter.state(ctx.ip);
      if (state.locked) {
        res.status(429).json({ error: "rate_limited", message: t().http.auth.retryIn(Math.ceil(state.retryAfterMs / 60000)) });
        return;
      }
      const str = (v: unknown) => (typeof v === "string" ? v : "");
      let user;
      try {
        // With a Resend key, a password registration gives back the code emailed to it.
        user = await registerWithInvite(db, { email: str(req.body?.email), password: str(req.body?.password), code: str(req.body?.inviteCode),
          ...(context.signupCodes ? { emailCode: str(req.body?.emailCode) } : {}) });
      } catch (err) {
        if (!(err instanceof RegisterError)) throw err;
        // Guessing codes counts like guessing passwords.
        if (err.code === "invalid_invite" || err.code === "invite_used") {
          const after = limiter.recordFailure(ctx.ip);
          audit(db, "register_failed", `${err.code} failures=${after.failures}`, ctx.ip);
        }
        res.status(err.status).json({ error: err.code, message: err.message, automationNotice: AUTOMATION_NOTICE });
        return;
      }
      limiter.recordSuccess(ctx.ip);
      const { session, token, csrfToken } = sessions.create(user.id, "primary", { ip: ctx.ip, userAgent: req.get("user-agent") ?? undefined });
      res.setHeader("Set-Cookie", sessionCookies("primary", token, csrfToken, { secure: ctx.secure, ttlMs: cfg.sessionTtlMs }));
      audit(db, "register_ok", user.username, ctx.ip);
      track(req, "signup", { method: "password", invite: Boolean(str(req.body?.inviteCode).trim()) }, user.id);
      log.info("user registered", { ip: ctx.ip });
      // The sandbox gets ready while the person fills in the profile step.
      warmNewAccount(context, user.id);
      followLoginTimezone(context, user.id, req.body?.timeZone);
      res.json({ ok: true, username: user.username, email: user.email, role: user.role, expiresAt: session.expiresAt });
    }),
  );
  // Emails the code a password registration needs; the same answer whether or not the email has an account.
  router.post(
    "/auth/register/code",
    requireKind("primary"),
    asyncHandler(async (req, res, ctx) => {
      if (!ctx.origin || !originAllowed(cfg, "primary", ctx.origin)) {
        res.status(403).json({ error: "origin_denied", message: t().http.common.originDenied });
        return;
      }
      if (refusedOutsideApp(cfg, req, res)) return;
      if (!context.signupCodes) { res.status(404).json({ error: "not_found" }); return; }
      const email = normalizeEmail(typeof req.body?.email === "string" ? req.body.email : "");
      if (!email) { res.status(400).json({ error: "invalid_email", message: t().http.auth.invalidEmail }); return; }
      const sent = await context.signupCodes.send(email, ctx.ip);
      if (!sent.ok) {
        if (sent.retryAfter) res.setHeader("Retry-After", String(sent.retryAfter));
        res.status(sent.status).json({ error: sent.error, message: sent.message, ...(sent.retryAfter ? { retryAfter: sent.retryAfter } : {}) });
        return;
      }
      res.json({ ok: true, retryAfter: sent.retryAfter, automationNotice: AUTOMATION_NOTICE });
    }),
  );
  router.post(
    "/auth/logout",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      const session = ctx.session!;
      // A signed-out window can no longer be watching the browser, so drop every
      // viewer lease it held (primary and any linked companion session) instead of
      // waiting for the TTL to expire.
      context.browser.releaseViewersForSession(session.id);
      for (const linked of sessions.linkedIds(session.id)) context.browser.releaseViewersForSession(linked);
      // This device stops getting the account's notifications.
      if (typeof req.body?.endpoint === "string") context.push?.unsubscribe(session.ownerId, req.body.endpoint);
      sessions.revoke(session.id, "logout");
      sessions.revokeLinked(session.id, "parent-logout");
      res.setHeader("Set-Cookie", clearSessionCookies("primary", ctx.secure));
      audit(db, "logout", undefined, ctx.ip);
      track(req, "logout");
      res.json({ ok: true });
    }),
  );
  router.post(
    "/auth/refresh",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res, ctx) => {
      // A heartbeat: the session and both cookies live another full TTL; the token stays the same.
      const renewed = sessions.heartbeat(ctx.session!);
      if (!renewed) {
        res.setHeader("Set-Cookie", clearSessionCookies("primary", ctx.secure));
        res.status(401).json({ error: "session_expired", message: t().http.auth.sessionExpired });
        return;
      }
      const csrf = ctx.cookies[COOKIE_NAMES.primary.csrf] ?? "";
      res.setHeader("Set-Cookie", sessionCookies("primary", ctx.cookies[COOKIE_NAMES.primary.session]!, csrf, { secure: ctx.secure, ttlMs: cfg.sessionTtlMs }));
      res.json({ ok: true, expiresAt: renewed.expiresAt });
    }),
  );
  router.get(
    "/auth/session",
    asyncHandler(async (req, res, ctx) => {
      const owner = ctx.session ? getUser(db, ctx.session.ownerId) : null;
      if (!ctx.session) {
        res.json({ authenticated: false, kind: ctx.kind, username: owner?.username ?? null, inviteEmail: cfg.inviteEmail || null, registrationRequiresInvite: registrationRequiresInvite(db),
          registerInApp: registrationClosedHere(cfg, req),
          // Whether a password registration needs the emailed code (a Resend key is configured).
          emailCode: Boolean(context.signupCodes), automationNotice: AUTOMATION_NOTICE });
        return;
      }
      res.json({
        authenticated: true,
        kind: ctx.kind,
        username: owner?.username ?? null,
        // The account's email; null for an account that only has the hidden placeholder.
        email: owner ? visibleEmail(db, owner.id) : null,
        role: owner?.role ?? null,
        // A new account's first step (the profile) is still ahead of it.
        onboarding: owner ? onboardingPending(db, owner.id) : false,
        expiresAt: ctx.session.expiresAt,
        secure: ctx.secure,
      });
    }),
  );
  // ------------------------------------------------- account email and password
  // A signed-in member changes the password with a code emailed to the account's email; an account
  // that has only the hidden placeholder names an email in the same form, gets the code there, and
  // the change binds it (src/control/auth/accountCode.ts). The owner's password belongs to the
  // deployment (auth/owner.ts), so the owner has none of this. Served by the root router (server.ts).

  /** The member behind the session, the code sender, and the email the code goes to; or the answer already given. */
  const passwordChange = (req: Request, res: Response, ctx: RequestContext) => {
    const user = getUser(db, ctx.session!.ownerId);
    if (!context.accountCodes || !user) { res.status(404).json({ error: "not_found" }); return null; }
    if (user.role === "owner") { res.status(403).json({ error: "owner_managed", message: t().http.account.ownerManaged }); return null; }
    const bound = visibleEmail(db, user.id);
    const email = bound ?? normalizeEmail(typeof req.body?.email === "string" ? req.body.email : "");
    if (!email) { res.status(400).json({ error: "invalid_email", message: t().http.auth.invalidEmail }); return null; }
    return { user, codes: context.accountCodes, email, purpose: bound ? "password" as const : "bind" as const };
  };
  router.get("/account/security", requireKind("primary"), requireSession, asyncHandler((_req, res, ctx) => {
    const user = getUser(db, ctx.session!.ownerId);
    res.json({ available: Boolean(context.accountCodes) && user?.role === "member", email: user ? visibleEmail(db, user.id) : null, minPassword: MIN_PASSWORD });
  }));
  router.post("/account/password/code", requireKind("primary"), requireSession, asyncHandler(async (req, res, ctx) => {
    const a = passwordChange(req, res, ctx);
    if (!a) return;
    const sent = await a.codes.send(a.user.id, a.purpose, a.email, ctx.ip);
    if (sent.ok) { res.json({ ok: true, retryAfter: sent.retryAfter }); return; }
    if (sent.retryAfter) res.setHeader("Retry-After", String(sent.retryAfter));
    res.status(sent.status).json({ error: sent.error, message: sent.message, ...(sent.retryAfter ? { retryAfter: sent.retryAfter } : {}) });
  }));
  router.post("/account/password", requireKind("primary"), requireSession, asyncHandler(async (req, res, ctx) => {
    const a = passwordChange(req, res, ctx);
    if (!a) return;
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    // Before the code: a password that is too short does not spend one of its tries.
    if (password.length < MIN_PASSWORD) { res.status(400).json({ error: "weak_password", message: t().http.auth.weakPassword(MIN_PASSWORD) }); return; }
    const check = verifyAccountCode(db, a.user.id, a.purpose, a.email, typeof req.body?.code === "string" ? req.body.code : "");
    if (!check.ok) { res.status(400).json({ error: `email_code_${check.reason}`, message: t().http.auth.emailCode[check.reason] }); return; }
    const rec = await hashPassword(password);
    db.exec("BEGIN IMMEDIATE");
    try {
      // Only a race gets past this with a taken address: one that was taken when asked got no code.
      const ok = consumeAccountCode(db, a.user.id, a.purpose, check.hash) && (a.purpose === "password" || (!emailTaken(db, a.email)
        && Number(db.prepare("UPDATE owners SET email=?,email_placeholder=0 WHERE id=? AND email_placeholder=1").run(a.email, a.user.id).changes) > 0));
      if (!ok) {
        db.exec("ROLLBACK");
        res.status(400).json({ error: "email_code_invalid", message: t().http.auth.emailCode.invalid });
        return;
      }
      db.prepare("UPDATE owners SET password_hash=?,password_salt=?,password_params=? WHERE id=?").run(rec.hash, rec.salt, rec.params, a.user.id);
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw err;
    }
    // Every other login of the account ends; this one stays.
    const revoked = sessions.revokeOthersForOwner(a.user.id, ctx.session!.id);
    audit(db, "account_password_changed", `${a.user.username} sessions_revoked=${revoked}${a.purpose === "bind" ? " email_bound" : ""}`, ctx.ip);
    track(req, "account_password_changed", { emailBound: a.purpose === "bind" });
    res.json({ ok: true, email: a.email });
  }));
  // The person's profile (src/control/profile.ts), kept centrally (this router is the root one: see server.ts).
  // Each save also rewrites its copy in the account's knowledge base, once that account's runtime is up.
  router.get("/profile", requireKind("primary"), requireSession, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(readProfile(db, ctxOf(req).session!.ownerId));
  });
  router.put("/profile", requireKind("primary"), requireSession, (req, res) => {
    const userId = ctxOf(req).session!.ownerId;
    let profile;
    try { profile = saveProfile(db, userId, req.body?.profile, Date.now(), req.body?.browser); } catch (err) {
      if (!(err instanceof ProfileError)) throw err;
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    const user = getUser(db, userId);
    void (user?.role === "owner" || !context.runtimeForUser ? Promise.resolve(db) : context.runtimeForUser(userId).then((r) => r.db))
      .then((accountDb) => { syncProfileMemory(db, accountDb, userId); })
      .catch((err: unknown) => log.warn("profile memory not written", { error: err instanceof Error ? err.message : String(err) }));
    res.json({ profile, onboarding: false });
  });
  // Skipping the first step after registering: it does not come back; the profile stays reachable in settings.
  router.post("/profile/skip", requireKind("primary"), requireSession, (req, res) => {
    const userId = ctxOf(req).session!.ownerId;
    finishOnboarding(db, userId);
    res.json({ onboarding: false });
  });
  // A member's own model keys and what its tasks run on (ownModels.ts); central, like the profile. A key is never returned.
  const ownModelsOf = (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const userId = ctxOf(req).session!.ownerId;
    if (context.ownModels && context.changeOwnModel && isMember(db, userId)) return { userId, own: context.ownModels, change: context.changeOwnModel };
    res.status(404).json({ error: "not_found" });
    return null;
  };
  type OwnModelsOf = NonNullable<ReturnType<typeof ownModelsOf>>;
  const ownModelsRoute = (act: (a: OwnModelsOf, req: Request) => Promise<boolean>) => asyncHandler(async (req, res) => {
    const a = ownModelsOf(req, res);
    if (!a) return;
    try {
      if (await act(a, req)) res.json(a.own.view(a.userId));
      else res.status(409).json({ error: "task_running", message: t().http.modelKeys.busy });
    } catch (err) {
      if (!(err instanceof OwnModelError)) throw err;
      res.status(err.status).json({ error: err.code, message: err.message });
    }
  });
  const ownProvider = (req: Request) => {
    const provider = req.params.provider;
    if (!isOwnProvider(provider)) throw new OwnModelError("bad_request", t().http.modelKeys.noKey);
    return provider;
  };
  router.get("/model-keys", requireKind("primary"), requireSession, ownModelsRoute(async () => true));
  router.put("/model-keys/choice", requireKind("primary"), requireSession, ownModelsRoute(async (a, req) => {
    const choice = a.own.parseChoice(a.userId, req.body);
    return a.change(a.userId, () => a.own.choose(a.userId, choice));
  }));
  // Only a change to the key in use waits for running tasks.
  router.put("/model-keys/:provider", requireKind("primary"), requireSession, ownModelsRoute(async (a, req) => {
    const provider = ownProvider(req);
    const checked = await a.own.check(provider, req.body?.key);
    const save = () => a.own.save(a.userId, provider, checked);
    if (a.own.active(a.userId)?.provider === provider) return a.change(a.userId, save);
    save();
    return true;
  }));
  router.delete("/model-keys/:provider", requireKind("primary"), requireSession, ownModelsRoute(async (a, req) => {
    const provider = ownProvider(req);
    const remove = () => a.own.remove(a.userId, provider);
    if (a.own.active(a.userId)?.provider === provider) return a.change(a.userId, remove);
    remove();
    return true;
  }));
  // The console language decides what language the account's agents write for people in.
  router.put("/account/locale", requireKind("primary"), requireSession, (req, res) => {
    const locale = req.body?.locale;
    if (!isLocale(locale)) { res.status(400).json({ error: "bad_request", message: t().http.common.unsupportedLocale }); return; }
    // A console reporting the language it opened in is not a person switching languages.
    if (req.body?.sync === true) { res.json({ ok: true, applied: context.tasks.syncLocale(locale) }); return; }
    context.tasks.setLocale(locale);
    track(req, "locale_change", { locale });
    res.json({ ok: true });
  });
  // How much of today's tokens the account has used, as a share only (the owner's has no limit).
  router.get("/account/quota", requireKind("primary"), requireSession, (_req, res) => {
    const quota = context.tasks.quota();
    res.setHeader("Cache-Control", "no-store");
    res.json(quota ? { limited: true, percent: Math.min(100, Math.floor(quota.used / quota.limit * 100)), resetsAt: quota.resetsAt } : { limited: false, ...(cfg.ownModel ? { ownKey: true } : {}) });
  });
}
