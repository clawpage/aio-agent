import type { Request, Response, Router } from "express";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { readSecretFile } from "../../../common/secrets.js";
import { getUser } from "../../auth/owner.js";
import { TurnConflictError } from "../../codex/manager.js";
import type { AppContext } from "../../context.js";
import { Dictation, DictationError, DICTATION_MAX_CHARS } from "../../dictation.js";
import { readFirmware } from "../../gadgetFirmware.js";
import { t } from "../../i18n/index.js";
import type { Locale } from "../../locale.js";
import { DailyLimitError } from "../../quota.js";
import { VoiceLog, type VoiceRecord } from "../../voiceLog.js";
import { ctxOf, param, asyncHandler, requireKind, requireSession, tracker } from "./route.js";

/** The console languages the speech server understands. */
const ASR_LOCALES: Locale[] = ["zh-CN", "zh-TW", "en"];

/** Speech to text for the console, and the voice gadget's own endpoints. */
export function voiceRoutes(router: Router, context: AppContext): void {
  const { cfg, db, log } = context;
  const track = tracker(context);

  /**
   * Voice input: the composer's recording (16-bit mono WAV, base64) goes to the
   * speech server at cfg.asrUrl (the one the voice gadget uses); only the text comes back,
   * polished by the same model as the gadget's dictation. The speech server
   * (X-ASR) hears Mandarin and English but not Spanish, so the
   * console offers the microphone only in the languages listed here.
   */
  const dictation = new Dictation(cfg, log);
  const voiceLog = new VoiceLog(cfg.voiceLog.dir, cfg.voiceLog.users, cfg.voiceLog.days, log);
  // The accounts the knowledge base is offered to (KbGateway): only their transcripts get its names.
  const kbReader = (user: { username: string; role: string } | null | undefined) =>
    Boolean(user && (user.role === "owner" || cfg.kbMcp.members.includes(user.username)));
  router.get("/asr", requireKind("primary"), requireSession, (_req, res) => {
    res.json({ enabled: Boolean(cfg.asrUrl), locales: ASR_LOCALES });
  });
  // The speech server answers two to six times slower after even ten seconds idle, so
  // while the user is talking the console asks for it to be woken (half a second of silence).
  const silence = Buffer.alloc(44 + 16_000);
  silence.write("RIFF", 0); silence.writeUInt32LE(36 + 16_000, 4); silence.write("WAVEfmt ", 8);
  silence.writeUInt32LE(16, 16); silence.writeUInt16LE(1, 20); silence.writeUInt16LE(1, 22);
  silence.writeUInt32LE(16_000, 24); silence.writeUInt32LE(32_000, 28); silence.writeUInt16LE(2, 32);
  silence.writeUInt16LE(16, 34); silence.write("data", 36); silence.writeUInt32LE(16_000, 40);
  let asrCalledAt = 0;
  const callAsr = (body: Buffer, timeoutMs: number) => {
    asrCalledAt = Date.now();
    return fetch(cfg.asrUrl, { method: "POST", headers: { "content-type": "audio/wav" }, body: new Uint8Array(body), signal: AbortSignal.timeout(timeoutMs) });
  };
  router.post("/asr/warm", requireKind("primary"), requireSession, (_req, res) => {
    if (cfg.asrUrl && Date.now() - asrCalledAt > 2_000) {
      void callAsr(silence, 5_000).then(r => r.body?.cancel()).catch(() => { /* only a warm-up */ });
    }
    res.status(204).end();
  });
  /**
   * How long a voice input took, on each side: the console reports its own
   * part (making the WAV; sending it and waiting for the text) under the `ref`
   * the text came with, and one log line puts it beside the server's.
   */
  const voiceTimings = new Map<string, { user: string; at: number; voiceId: string | null; fields: Record<string, number | null> }>();
  router.post("/asr/timing", requireKind("primary"), requireSession, (req, res) => {
    const entry = voiceTimings.get(typeof req.body?.ref === "string" ? req.body.ref : "");
    const ms = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 600_000 ? Math.round(v) : null);
    if (entry && entry.user === getUser(db, ctxOf(req).session!.ownerId)?.username) {
      voiceTimings.delete(req.body.ref);
      const attempts = Number.isInteger(req.body.attempts) && req.body.attempts >= 1 && req.body.attempts <= 5 ? req.body.attempts as number : null;
      const client = { prepareMs: ms(req.body.prepareMs), uploadMs: ms(req.body.uploadMs), roundTripMs: ms(req.body.roundTripMs), attempts };
      const serverMs = entry.fields.serverMs ?? 0;
      const networkMs = client.roundTripMs === null ? null : Math.max(0, client.roundTripMs - serverMs);
      log.info("voice input timing", { account: entry.user, ...entry.fields, ...client, networkMs });
      if (entry.voiceId) voiceLog.annotate(entry.voiceId, { client: { ...client, networkMs } });
    }
    res.status(204).end();
  });
  router.post("/asr", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    if (!cfg.asrUrl) { res.status(404).json({ error: "not_configured", message: t().http.voice.notConfigured }); return; }
    const audio = Buffer.from(typeof req.body?.audioBase64 === "string" ? req.body.audioBase64 : "", "base64");
    if (audio.byteLength < 44 || audio.toString("ascii", 0, 4) !== "RIFF") { res.status(400).json({ error: "bad_audio", message: t().http.voice.badAudio }); return; }
    // The speech server takes about a minute of 16 kHz audio.
    if (audio.byteLength > 2 * 1024 * 1024) { res.status(413).json({ error: "too_long", message: t().http.voice.tooLong }); return; }
    const user = getUser(db, ctxOf(req).session!.ownerId);
    const mic = req.body?.microphone;
    const name = (v: unknown) => (typeof v === "string" ? v.slice(0, 120) : "");
    const microphone = mic && typeof mic === "object" ? {
      used: name(mic.used),
      inputs: Array.isArray(mic.inputs) ? mic.inputs.slice(0, 12).map(name) : [],
      rate: typeof mic.rate === "number" && Number.isFinite(mic.rate) ? mic.rate : null,
    } : null;
    const record: Omit<VoiceRecord, "audio"> = { user: user?.username ?? "?", platform: req.get("x-client-platform") ?? null, microphone, asr: null, polish: null, error: null };
    const received = Date.now();
    let ref: string | null = null;
    let answeredMs: number | null = null;
    try {
      // How long the speech server had been idle: past about ten seconds it is slow.
      const idleMs = asrCalledAt ? received - asrCalledAt : null;
      let started = Date.now();
      const upstream = await callAsr(audio, 30_000);
      if (!upstream.ok) throw new Error(`upstream ${upstream.status}`);
      const json = (await upstream.json()) as { text?: unknown; raw?: unknown; model?: unknown; words?: unknown };
      const heard = typeof json.text === "string" ? json.text.trim() : "";
      record.asr = { url: cfg.asrUrl, model: typeof json.model === "string" ? json.model : null, ms: Date.now() - started, idleMs, text: heard, raw: typeof json.raw === "string" ? json.raw : null };
      started = Date.now();
      // The speech server's vocabulary, which it may still have misheard (an older server sends none).
      const terms = Array.isArray(json.words) ? json.words.filter((w): w is string => typeof w === "string").slice(0, 200) : [];
      const out = heard ? await dictation.polish(heard, { names: kbReader(user), terms }) : { text: "", polished: false };
      if (heard) record.polish = { model: cfg.polishModel, effort: cfg.polishEffort, ms: Date.now() - started, ...out };
      ref = randomUUID();
      answeredMs = Date.now() - received;
      res.json({ ...out, ref });
      track(req, "voice_input", { ok: true, seconds: Math.round((audio.byteLength - 44) / 32000) });
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err);
      track(req, "voice_input", { ok: false });
      log.warn("asr failed", { error: record.error });
      res.status(502).json({ error: "asr_unavailable", message: t().http.voice.unavailable });
    }
    const voiceId = voiceLog.record({ ...record, audio });
    if (ref) {
      for (const [key, old] of voiceTimings) if (received - old.at > 5 * 60_000 || voiceTimings.size >= 100) voiceTimings.delete(key);
      voiceTimings.set(ref, { user: record.user, at: received, voiceId, fields: {
        seconds: Math.round(((audio.byteLength - 44) / 32_000) * 10) / 10, kb: Math.round(audio.byteLength / 1024),
        idleMs: record.asr?.idleMs ?? null, asrMs: record.asr?.ms ?? null, polishMs: record.polish?.ms ?? null, serverMs: answeredMs,
      } });
    }
  }));
  // ---------------------------------------------------------------- gadget
  // The voice gadget (the desk device) speaks for one account with a bearer token
  // from cfg.gadgetTokenPath instead of a login; no cookies, so no CSRF to check.
  // `AIO_GADGET_USER=<username>` in the same file names that account (its own
  // runtime, tasks and sandbox); without it the gadget speaks for the owner.
  /** The account the gadget speaks for: the one AIO_GADGET_USER names, else the owner. */
  const gadgetUser = (): { id: string; username: string; role: string } | undefined => {
    const named = readSecretFile(cfg.gadgetTokenPath, "AIO_GADGET_USER");
    if (named.ok) return db.prepare("SELECT id,username,role FROM owners WHERE username=?").get(named.value) as { id: string; username: string; role: string } | undefined;
    const owner = getUser(db, cfg.runtimeUserId ?? "owner_1");
    return owner?.role === "owner" ? owner : undefined;
  };
  /** The account the request's gadget token speaks for, or null after answering 401. */
  const gadgetCaller = (req: Request, res: Response): { id: string; username: string; role: string } | null => {
    const secret = readSecretFile(cfg.gadgetTokenPath, "AIO_GADGET_TOKEN");
    const given = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
    const digest = (s: string) => createHash("sha256").update(s).digest();
    const user = gadgetUser();
    if (!secret.ok || !given || !timingSafeEqual(digest(secret.value), digest(given)) || !user) {
      res.status(401).json({ error: "unauthenticated" });
      return null;
    }
    return user;
  };
  const gadgetAccount = async (req: Request, res: Response): Promise<{ userId: string; tasks: AppContext["tasks"] } | null> => {
    const user = gadgetCaller(req, res);
    if (!user) return null;
    if (user.role === "owner") return { userId: user.id, tasks: context.tasks };
    try {
      if (!context.runtimeForUser) throw new Error("no member runtimes");
      return { userId: user.id, tasks: (await context.runtimeForUser(user.id)).tasks };
    } catch {
      res.status(503).json({ error: "runtime_unavailable", message: t().http.common.runtimeUnavailable });
      return null;
    }
  };
  // The owner reads the gadget account's conversation here (owner-only, read-only).
  // `account` is null unless the gadget speaks for a member: the owner's own
  // gadget messages are already in the owner's main session.
  router.get("/gadget/history", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const user = gadgetUser();
    const limit = Math.min(Math.max(Number(req.query.limit ?? 50) || 0, 0), 200);
    const before = typeof req.query.before === "string" && /^\d+$/.test(req.query.before) ? Number(req.query.before) : null;
    if (!user || user.role === "owner" || !context.runtimeForUser) { res.json({ account: null, messages: [], more: false }); return; }
    try {
      const runtime = await context.runtimeForUser(user.id);
      res.json({ account: user.username, ...runtime.tasks.gadgetHistory(user.id, before, limit) });
    } catch {
      res.status(503).json({ error: "runtime_unavailable", message: t().http.common.runtimeUnavailableFor(user.username) });
    }
  }));
  // The gadget's usage page: the JSON at cfg.gadgetUsageUrl (Usage HUD's snapshot on the host), passed through as is.
  router.get("/gadget/usage", requireKind("primary"), asyncHandler(async (req, res) => {
    if (!gadgetCaller(req, res)) return;
    res.setHeader("Cache-Control", "no-store");
    if (!cfg.gadgetUsageUrl) { res.status(404).json({ error: "not_configured" }); return; }
    try {
      const upstream = await fetch(cfg.gadgetUsageUrl, { signal: AbortSignal.timeout(5_000) });
      const text = await upstream.text();
      if (!upstream.ok || text.length > 64 * 1024) throw new Error(`upstream ${upstream.status}`);
      res.json(JSON.parse(text));
    } catch {
      res.status(502).json({ error: "usage_unavailable", message: t().http.tasks.gadgetUsageUnavailable });
    }
  }));
  // Firmware updates over Wi-Fi: what is offered, then the image itself.
  router.get("/gadget/firmware", requireKind("primary"), (req, res) => {
    const caller = gadgetCaller(req, res);
    if (!caller) return;
    res.setHeader("Cache-Control", "no-store");
    const firmware = readFirmware(cfg.gadgetFirmwareDir);
    // The gadget says what it runs (`?running=<app ELF SHA-256>`): with no cable, the log is where to see it.
    const running = typeof req.query.running === "string" && /^[a-f0-9]{64}$/.test(req.query.running) ? req.query.running : null;
    // And its battery meter (percent, mV, seconds since unplugged, where it started, per mille of that with the screen off).
    const int = (name: string) => (typeof req.query[name] === "string" && /^-?\d{1,9}$/.test(req.query[name] as string) ? Number(req.query[name]) : undefined);
    const battery = int("pct") === undefined ? null : {
      pct: int("pct"), mv: int("mv"), onBattery: int("on_battery") === 1, secs: int("secs"),
      fromPct: int("from_pct"), fromMv: int("from_mv"), screenOffPm: int("screen_off_pm"),
      // Where the time went: resting, really in light sleep, a core at full speed, and the power locks held longest.
      restingPm: int("resting_pm"), sleptPm: int("slept_pm"), sleeps: int("sleeps"), busyPm: int("busy_pm"),
      awake: typeof req.query.awake === "string" ? req.query.awake.replace(/[^\w .,%-]/g, "").slice(0, 64) : undefined,
    };
    // Free PSRAM now and its low-water mark since boot, in KB: long recordings are the big allocations.
    const memory = int("psram_kb") === undefined ? null : { psramKb: int("psram_kb"), psramMinKb: int("psram_min_kb") };
    log.info("gadget firmware check", { account: caller.username, running: running?.slice(0, 12) ?? null, offered: firmware?.elfSha256.slice(0, 12) ?? null, battery, memory });
    if (!firmware) { res.status(404).json({ error: "no_firmware" }); return; }
    const { file: _file, ...info } = firmware;
    res.json(info);
  });
  router.get("/gadget/firmware.bin", requireKind("primary"), (req, res) => {
    if (!gadgetCaller(req, res)) return;
    const firmware = readFirmware(cfg.gadgetFirmwareDir);
    if (!firmware) { res.status(404).json({ error: "no_firmware" }); return; }
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(firmware.size), "Cache-Control": "no-store" });
    const stream = fs.createReadStream(firmware.file).on("error", () => res.destroy());
    res.on("close", () => stream.destroy()); // an aborted download would otherwise keep the fd open
    stream.pipe(res);
  });
  // The dictation page: what the gadget heard, polished and typed at the cursor on the host Mac.
  router.post("/gadget/dictation", requireKind("primary"), asyncHandler(async (req, res) => {
    const caller = gadgetCaller(req, res);
    if (!caller) return;
    if (!dictation.enabled) { res.status(404).json({ error: "not_configured" }); return; }
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text || text.length > DICTATION_MAX_CHARS) { res.status(400).json({ error: "bad_request" }); return; }
    // The gadget's side of the timing (seconds recorded, ms to upload and transcribe them, its previous send's round trip) and its free PSRAM.
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 10) / 10 : undefined);
    const gadget = { audioS: num(req.body?.audioS), asrMs: num(req.body?.asrMs), prevSendMs: num(req.body?.prevSendMs),
      psramKb: num(req.body?.psramKb), psramMinKb: num(req.body?.psramMinKb) };
    const started = Date.now();
    const out = await dictation.polish(text, { names: kbReader(caller) });
    const polishMs = Date.now() - started;
    try {
      await dictation.type(out.text);
    } catch (err) {
      const code = err instanceof DictationError ? err.code : "bridge_unavailable";
      log.warn("gadget dictation not typed", { account: caller.username, code });
      res.status(code === "not_trusted" ? 409 : code === "not_configured" ? 404 : 502).json({ error: code, text: out.text });
      return;
    }
    log.info("gadget dictation typed", { account: caller.username, chars: out.text.length, polished: out.polished, polishMs, typeMs: Date.now() - started - polishMs, ...gadget });
    res.json({ text: out.text, polished: out.polished });
  }));
  router.post("/gadget/messages", requireKind("primary"), asyncHandler(async (req, res) => {
    const account = await gadgetAccount(req, res);
    if (!account) return;
    try {
      const b = req.body ?? {};
      if (typeof b.text !== "string" || typeof b.clientMessageId !== "string") throw new Error(t().http.tasks.badMessage);
      const row = account.tasks.submitGadget({ userId: account.userId, text: b.text, clientMessageId: b.clientMessageId });
      res.status(202).json(account.tasks.gadgetReply(row.id, account.userId));
    } catch (err) {
      if (err instanceof DailyLimitError) { res.status(429).json({ error: "daily_limit", message: err.message, resetsAt: err.resetsAt }); return; }
      res.status(err instanceof TurnConflictError ? 409 : 400).json({ error: "gadget_submit_failed", message: err instanceof Error ? err.message : t().http.tasks.sendFailed });
    }
  }));
  // `?wait=N` (at most 25 s) holds the answer back until the message is done or N
  // seconds pass, so the gadget hears of the answer at once without polling fast.
  router.get("/gadget/messages/:id", requireKind("primary"), asyncHandler(async (req, res) => {
    const account = await gadgetAccount(req, res);
    if (!account) return;
    const read = () => account.tasks.gadgetReply(param(req, "id"), account.userId);
    let reply = read();
    const until = Date.now() + Math.min(Math.max(Number(req.query.wait) || 0, 0), 25) * 1000;
    while (reply && !reply.done && Date.now() < until && !res.writableEnded && !req.socket.destroyed) {
      await new Promise(resolve => setTimeout(resolve, 200));
      reply = read();
    }
    res.setHeader("Cache-Control", "no-store");
    if (!reply) { res.status(404).json({ error: "not_found" }); return; }
    res.json(reply);
  }));
}
