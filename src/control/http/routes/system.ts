import type { Router } from "express";
import { appVersion } from "../../../common/build.js";
import { API_MIN, API_VERSION } from "../../../common/version.js";
import { isMember } from "../../auth/policy.js";
import type { AppContext } from "../../context.js";
import { t } from "../../i18n/index.js";
import { ctxOf, asyncHandler, requireKind, requireSession, workspaceOrigin, tracker } from "./route.js";

/** Version, health, status, presence and phone notifications. */
export function systemRoutes(router: Router, context: AppContext): void {
  const { cfg, agent, container, hostTokens, db } = context;
  const track = tracker(context);

  // The API version this control plane serves: a UI (web or packaged) built for another one says so.
  router.get("/version", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    // A console page kept from before accounts had their own hosts cannot frame them (its CSP names the shared one).
    const apiMin = cfg.workspaceAccountHosts ? Math.max(API_MIN, 16) : API_MIN;
    res.json({ component: "control", version: appVersion(), api: API_VERSION, apiMin });
  });
  // ------------------------------------------------------------- status/health

  router.get(
    "/status",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      const [agentStatus, hostAuth, sandboxState, sandboxReady] = await Promise.all([
        agent.status(),
        cfg.memberRuntime ? Promise.resolve({ok:true,authMethod:null,email:null,planType:null,error:null,expiresAt:null}) : hostTokens.status(),
        container.inspect(),
        container.isReady(),
      ]);
      // A container stopped for idleness is asleep, not broken; the console's own heartbeat is waking it.
      // A dozing one is up (only its browser is released), so it reports nothing.
      const idle = context.idle && context.idle.state !== "running" && context.idle.state !== "dozing" ? context.idle.state : null;
      if (isMember(db, ctxOf(_req).session!.ownerId)) {
        res.json({ agent: { sessionReady: agentStatus.sessionReady, lastError: agentStatus.sessionReady ? null : t().http.common.connecting },
          // A member learns that the start failed, not why.
          hostAuth: { ok: hostAuth.ok }, sandbox: { running: sandboxState.running, healthy: sandboxReady, setupError: context.sandboxSetupError ? t().http.common.connecting : null, surfaces: context.sandboxSurfaces, idle },
          workspaceOrigin: workspaceOrigin(ctxOf(_req), cfg) });
        return;
      }
      // Refresh surfaces on demand so the dashboard is not stuck on stale data;
      // a stopped (idle) container has none, and probing it only waits for timeouts.
      if (sandboxState.running) {
        try {
          context.sandboxSurfaces = await container.surfaces();
        } catch {
          /* keep the previous snapshot */
        }
      }
      res.json({
        agent: agentStatus,
        hostAuth: { ok: hostAuth.ok, authMethod: hostAuth.authMethod, email: hostAuth.email, planType: hostAuth.planType, error: hostAuth.error, expiresAt: hostAuth.expiresAt },
        sandbox: {
          name: container.name,
          running: sandboxState.running,
          healthy: sandboxReady,
          image: sandboxState.image,
          managed: sandboxState.managedLabel === "1",
          setupError: context.sandboxSetupError,
          surfaces: context.sandboxSurfaces,
          idle,
        },
        workspaceOrigin: workspaceOrigin(ctxOf(_req), cfg),
      });
    }),
  );
  /**
   * The console is on a screen (sent every 20 s while it is). Only a beat that
   * says someone touched it lately (`attended`) counts toward keeping the
   * sandbox: together with sandbox use it decides when an idle container is
   * stopped, and a stopped one starts warming up the moment its owner comes
   * back. Older consoles send no flag, so a tab left open for days on one no
   * longer holds the container.
   */
  router.post(
    "/presence",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      if (req.body?.attended === true) context.idle?.foreground();
      // The device's own push subscription, when it has one: only that device stays quiet while on screen.
      context.push?.presence(ctxOf(req).session!.ownerId, req.body?.endpoint);
      res.json({ ok: true });
    }),
  );
  /**
   * Phone notifications: the Web Push key to subscribe with, whether the iOS app's APNs is set up,
   * this account's devices and, for `?endpoint=`, whether that device is one of them.
   */
  router.get("/push", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!context.push) { res.json({ supported: false }); return; }
    const ownerId = ctxOf(req).session!.ownerId;
    const endpoint = typeof req.query.endpoint === "string" ? req.query.endpoint : "";
    res.json({ supported: true, publicKey: context.push.publicKey, apns: context.push.apns, devices: context.push.count(ownerId), ...(endpoint ? { subscribed: context.push.has(ownerId, endpoint) } : {}) });
  }));
  router.post("/push/subscribe", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    if (!context.push) { res.status(404).json({ error: "push_unavailable", message: t().http.push.unavailable }); return; }
    try {
      const ownerId = ctxOf(req).session!.ownerId;
      // The iOS app sends its APNs device token instead of a Web Push subscription.
      const endpoint = req.body?.apns
        ? context.push.subscribeApns(ownerId, req.body.apns.token, req.body.apns.environment, req.get("user-agent") ?? "")
        : (context.push.subscribe(ownerId, req.body?.subscription ?? {}, req.get("user-agent") ?? ""), undefined);
      track(req, "push_subscribe");
      res.json({ ok: true, devices: context.push.count(ownerId), ...(endpoint ? { endpoint } : {}) });
    } catch (err) { res.status(400).json({ error: "bad_subscription", message: err instanceof Error ? err.message : t().http.push.badSubscription }); }
  }));
  router.post("/push/unsubscribe", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const endpoint = typeof req.body?.endpoint === "string" ? req.body.endpoint : "";
    if (context.push && endpoint) context.push.unsubscribe(ctxOf(req).session!.ownerId, endpoint);
    track(req, "push_unsubscribe");
    res.json({ ok: true });
  }));
  router.post("/push/test", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    if (!context.push) { res.status(404).json({ error: "push_unavailable", message: t().http.push.unavailable }); return; }
    const sent = await context.push.notify(ctxOf(req).session!.ownerId, { title: t().http.push.testTitle, body: t().http.push.testBody, tag: "test" }, { force: true });
    res.json({ sent });
  }));
  router.get(
    "/health",
    asyncHandler(async (_req, res) => {
      res.json({ ok: true });
    }),
  );
}
