import type { Router } from "express";
import { createInvite, listInvites, revokeInvite } from "../../auth/invites.js";
import type { AppContext } from "../../context.js";
import { audit } from "../../db.js";
import { DEVICE_KINDS, type DeviceKind } from "../../deviceLink.js";
import { t } from "../../i18n/index.js";
import { readSoul, writeSoul, SoulError, DEFAULT_SOUL, SOUL_MAX_BYTES } from "../../soul.js";
import { dispatchLog, recallStats } from "../../tasks/recall.js";
import { ctxOf, asyncHandler, requireKind, requireSession } from "./route.js";

/** Models, administrator settings, and the account's linked devices. */
export function settingsRoutes(router: Router, context: AppContext): void {
  const { cfg, agent, db } = context;

  // ----------------------------------------------------------------- models

  router.get(
    "/models",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      try {
        // Through the manager: it marks this product's configured default model,
        // which is not the CLI's own default.
        const models = await agent.listModels();
        res.json({
          models: models.map((m) => ({
            id: m.id,
            displayName: m.displayName,
            description: m.description,
            isDefault: m.isDefault,
            reasoningEfforts: m.supportedReasoningEfforts,
            defaultReasoningEffort: m.defaultReasoningEffort,
            inputModalities: m.inputModalities,
            modelProvider: m.modelProvider ?? null,
          })),
        });
      } catch (err) {
        res.status(503).json({ error: "models_unavailable", message: err instanceof Error ? err.message : String(err), models: [] });
      }
    }),
  );
  // Owner-only source text, independent of model catalog availability.
  router.get('/settings/soul',requireKind('primary'),requireSession,asyncHandler(async(_req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.json({...readSoul(cfg),defaultContent:DEFAULT_SOUL,maxBytes:SOUL_MAX_BYTES});
  }));
  router.put('/settings/soul',requireKind('primary'),requireSession,asyncHandler(async(req,res)=>{
    try {
      const result=writeSoul(cfg,req.body?.content,req.body?.revision);
      audit(db,'soul_updated',result.revision,ctxOf(req).ip);
      res.setHeader('Cache-Control','no-store');res.json({ok:true,...result});
    } catch(err) {if(err instanceof SoulError){res.status(err.status).json({error:'invalid_soul',message:err.message});return;}throw err;}
  }));
  // ---------------------------------------------------------------- settings

  /**
   * Unified owner settings applied to every later message. Reading them back is
   * what makes the choice durable across devices and reloads; the response also
   * carries the configured default so the UI can render an explicit "default".
   */
  // How well the dispatcher finds past tasks (owner only, like all of /settings).
  router.get("/settings/recall", requireKind("primary"), requireSession, (req, res) => {
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
    res.setHeader("Cache-Control", "no-store");
    res.json({ stats: recallStats(db, ctxOf(req).session!.ownerId, days) });
  });
  // Invite codes for self-registration (owner only, like all of /settings).
  router.get("/settings/invites", requireKind("primary"), requireSession, (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ invites: listInvites(db) });
  });
  router.post("/settings/invites", requireKind("primary"), requireSession, (req, res) => {
    const invite = createInvite(db, typeof req.body?.note === "string" ? req.body.note : "");
    audit(db, "invite_created", undefined, ctxOf(req).ip);
    res.json({ invite });
  });
  router.delete("/settings/invites/:code", requireKind("primary"), requireSession, (req, res) => {
    if (!revokeInvite(db, String(req.params.code))) { res.status(409).json({ error: "not_revocable", message: t().http.auth.inviteNotRevocable }); return; }
    audit(db, "invite_revoked", undefined, ctxOf(req).ip);
    res.json({ ok: true });
  });
  // Owner debug: how one message was dispatched, step by step (owner only, like all of /settings).
  router.get("/settings/dispatch-log/:taskId", requireKind("primary"), requireSession, (req, res) => {
    const ownerId = ctxOf(req).session!.ownerId;
    const task = db.prepare("SELECT id,title,input_text,status FROM tasks WHERE id=?").get(String(req.params.taskId)) as { id: string; title: string; input_text: string; status: string } | undefined;
    res.setHeader("Cache-Control", "no-store");
    if (!task || !context.tasks.belongsTo(task.id, ownerId)) { res.status(404).json({ error: "not_found", message: t().http.tasks.notFound }); return; }
    res.json({ task: { id: task.id, title: task.title, text: task.input_text, status: task.status }, entries: dispatchLog(db, ownerId, task.id) });
  });
  router.get(
    "/settings",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      const settings = agent.agentSettings();
      let models: Array<{
        id: string;
        displayName: string;
        supportedReasoningEfforts: string[];
        defaultReasoningEffort: string | null;
        inputModalities: string[];
        modelProvider: string | null;
      }> = [];
      try {
        models = (await agent.listModels()).map((m) => ({
          id: m.id,
          displayName: m.displayName,
          supportedReasoningEfforts: m.supportedReasoningEfforts,
          defaultReasoningEffort: m.defaultReasoningEffort,
          inputModalities: m.inputModalities,
          modelProvider: m.modelProvider ?? null,
        }));
      } catch {
        // A settings read must still answer with the stored choice when the model
        // catalog is temporarily unavailable; validation happens on save.
        models = [];
      }
      // `savedModelAvailable` is null when the catalog is unknown: the UI must not
      // claim a stored model is unusable just because Codex is not up yet.
      const savedModelAvailable =
        models.length === 0 ? null : settings.model === null || models.some((m) => m.id === settings.model);
      res.json({ settings, defaultModel: cfg.agent.defaultModel, models, savedModelAvailable });
    }),
  );
  /**
   * Save the unified settings. A partial body is merged with the stored value so
   * a caller may update just the model; a malformed or unknown field is refused
   * (never silently coerced) and the stored choice is left untouched on failure.
   */
  router.put(
    "/settings",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const body: unknown = req.body ?? {};
      if (typeof body !== "object" || body === null || Array.isArray(body)) {
        res.status(400).json({ error: "invalid_settings", message: t().http.settings.notObject });
        return;
      }
      const record = body as Record<string, unknown>;
      if (!("model" in record) && !("effort" in record)) {
        res.status(400).json({ error: "invalid_settings", message: t().http.settings.nothingToSave });
        return;
      }
      let models: Array<{ id: string; displayName: string; supportedReasoningEfforts: string[]; defaultReasoningEffort: string | null }>;
      try {
        models = await agent.listModels();
      } catch (err) {
        res.status(503).json({ error: "models_unavailable", message: err instanceof Error ? err.message : String(err) });
        return;
      }
      if (models.length === 0) {
        res.status(503).json({ error: "models_unavailable", message: t().http.settings.modelsUnavailable });
        return;
      }
      const stored = agent.agentSettings();
      // Merge a partial body over the stored value, then validate the whole thing.
      const candidate = {
        model: "model" in record ? record.model : stored.model,
        effort: "effort" in record ? record.effort : stored.effort,
      };
      const result = agent.saveAgentSettings(candidate, models);
      if (!result.ok) {
        res.status(400).json({ error: "invalid_settings", message: result.message });
        return;
      }
      audit(db, "agent_settings_updated", JSON.stringify(result.settings), ctxOf(req).ip);
      res.json({ ok: true, settings: result.settings });
    }),
  );
  // ----------------------------------------------------------- phone

  // The account's own phone: whether it has one (host USB for the owner, or a linked Mac) and whether it is connected.
  // The screen itself is a WebSocket (PhoneGateway).
  router.get(
    "/phone",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const userId = ctxOf(req).session!.ownerId;
      if (!context.phone?.available(userId)) { res.json({ available: false, device: null }); return; }
      const status = await context.phone.status(userId);
      res.json({ available: true, reachable: status !== null, device: status?.device ?? null });
    }),
  );
  // The screen now, for a task card that used the phone.
  router.get(
    "/phone/screenshot",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const shot = await context.phone?.screenshot(ctxOf(req).session!.ownerId);
      if (!shot) { res.status(404).json({ error: "phone_unavailable", message: t().http.phone.notConnected }); return; }
      res.setHeader("Cache-Control", "no-store");
      res.type(shot.type).send(shot.body);
    }),
  );
  // Macs this account linked to offer their phones (the app's bridge dials in with the token, DeviceLinks),
  // as kind "ios", iPhones the iOS app linked to offer their photos, reminders and calendar (iosDevice.ts), and as kind "android",
  // phones the Android app linked (docs/EXEC-ENVS.md).
  // The token is returned once, to the console that asked for it, which hands it to the app.
  const linkKind = (raw: unknown): DeviceKind | null => raw === undefined || raw === "" ? "mac" : DEVICE_KINDS.find((k) => k === raw) ?? null;
  router.get("/device-links", requireKind("primary"), requireSession, (req, res) => {
    const kind = linkKind(req.query.kind);
    if (!kind) { res.status(400).json({ error: "bad_request" }); return; }
    const ownerId = ctxOf(req).session!.ownerId;
    // `envs`: this account's agent has the execution environments (docs/EXEC-ENVS.md), so a phone's own browser is worth a switch.
    const envs = context.cfg.execEnvs === true && (!context.cfg.execEnvsOwnerOnly || ownerId === (context.cfg.runtimeUserId ?? "owner_1") || context.deviceLinks?.hasLink(ownerId, "android") === true);
    res.json({ links: context.deviceLinks?.list(ownerId, kind) ?? [], envs });
  });
  router.post("/device-links", requireKind("primary"), requireSession, (req, res) => {
    if (!context.deviceLinks) { res.status(404).json({ error: "not_found" }); return; }
    const kind = linkKind(req.body?.kind);
    if (!kind) { res.status(400).json({ error: "bad_request" }); return; }
    const name = typeof req.body?.name === "string" ? req.body.name : "";
    const { link, token } = context.deviceLinks.create(ctxOf(req).session!.ownerId, name, kind);
    audit(db, kind === "mac" ? "device_link_created" : `${kind}_link_created`, link.id, ctxOf(req).ip);
    res.setHeader("Cache-Control", "no-store");
    res.json({ link, token });
  });
  router.delete("/device-links/:id", requireKind("primary"), requireSession, (req, res) => {
    const removed = context.deviceLinks?.revoke(ctxOf(req).session!.ownerId, String(req.params.id)) ?? false;
    if (removed) audit(db, "device_link_revoked", String(req.params.id), ctxOf(req).ip);
    res.status(removed ? 200 : 404).json({ ok: removed });
  });
  // What the account's connected iPhone says about its abilities (photos, reminders, calendar), for the console's list.
  router.get(
    "/ios-device",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const userId = ctxOf(req).session!.ownerId;
      if (!context.deviceLinks?.hasLink(userId, "ios")) { res.json({ linked: false, reachable: false, abilities: null }); return; }
      const status = (await context.ios?.status(userId)) ?? null;
      res.json({ linked: true, reachable: status !== null, abilities: status?.abilities ?? null });
    }),
  );
}
