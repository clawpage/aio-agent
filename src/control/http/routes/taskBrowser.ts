import type { Request, Router } from "express";
import { PERSON_KEY } from "../../browser/tabs.js";
import type { AppContext } from "../../context.js";
import { t } from "../../i18n/index.js";
import { vaultLogin, VaultError } from "../../vault.js";
import { ctxOf, param, asyncHandler, requireKind, requireSession, tracker } from "./route.js";
import { taskBrowserState } from "./taskBrowserState.js";

/** The browser tabs of a task: watching them, taking over and handing back. */
export function taskBrowserRoutes(router: Router, context: AppContext): void {
  const { cfg, db, log } = context;
  const track = tracker(context);
  const { personal } = taskBrowserState(context);

  // A task's browser tabs: what its agent is doing there, and the person taking over or handing back.
  const taskBrowserKey = (req: Request): string | null => {
    const id = param(req, "id");
    return context.tasks.belongsTo(id, ctxOf(req).session!.ownerId) ? context.tasks.browserKey(id) : null;
  };
  // The person handed back a page they had taken over: a task that ended its turn waiting for them carries on.
  // Only here, where the person does it: a reply hands pages back too (handBackToAgent), and carries the task on itself.
  const continueAfterHandBack = (req: Request, url: string | null) => {
    try {
      if (context.tasks.continueAfterHandBack(param(req, "id"), ctxOf(req).session!.ownerId, url)) track(req, "browser_handback_continue");
    } catch (err) {
      log.warn("hand-back did not continue the task", { error: err instanceof Error ? err.message : String(err) });
    }
  };
  router.get("/tasks/:id/browser", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const key = taskBrowserKey(req);
    if (!key) { res.status(404).json({ error: "not_found" }); return; }
    res.setHeader("Cache-Control", "no-store");
    res.json({ tabs: context.tabs ? (await context.tabs.list(key)).map(personal) : [] });
  }));
  router.get("/tasks/:id/browser/screenshot", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const key = taskBrowserKey(req);
    const shot = key && context.tabs ? await context.tabs.screenshot(key, String(req.query.tab ?? "")) : null;
    if (!shot) { res.status(404).json({ error: "not_found" }); return; }
    res.setHeader("Cache-Control", "no-store");
    res.type(shot.mimeType).send(Buffer.from(shot.data, "base64"));
  }));
  // The page a task's browser last showed, after its tab was closed: its picture, and opening it again.
  router.get("/tasks/:id/browser/last-shot", requireKind("primary"), requireSession, (req, res) => {
    const key = taskBrowserKey(req);
    const shot = key ? context.tabs?.lastShot?.(key) : null;
    if (!shot) { res.status(404).json({ error: "not_found" }); return; }
    res.setHeader("Cache-Control", "private, max-age=60");
    res.type("image/jpeg").send(shot);
  });
  router.post("/tasks/:id/browser/reopen", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const key = taskBrowserKey(req);
    const last = key ? context.tabs?.lastPage?.(key) : null;
    if (!key || !last || !context.tabs?.reopen) { res.status(404).json({ error: "not_found", message: t().http.browser.noReopen }); return; }
    // A task's page is often closed because the browser was released for idleness: bring it back first
    // (as for a link the person opens), or the tab server finds no Chromium to open the page in.
    const started = Date.now();
    try {
      await context.browser.wake();
    } catch (err) {
      log.warn("task page reopen: browser wake failed", { wakeMs: Date.now() - started });
      res.status(503).json({ error: "browser_wake_failed", message: err instanceof Error ? err.message : t().http.browser.wakeFailedRetry });
      return;
    }
    const wakeMs = Date.now() - started;
    // Only the page the task itself was on: the address is never taken from the request.
    const out = await context.tabs.reopen(key, last.url, last.title);
    // A person waits on this button: where the time went is what a slow reopen is diagnosed from.
    log.info("task page reopened", { status: out.status, wakeMs, openMs: Date.now() - started - wakeMs });
    res.status(out.status).json(out.body);
  }));
  // A phone cannot raise its keyboard inside the remote browser view, so its native
  // input bar types into the tab the person took over through here.
  const heldTab = (req: Request): { tab?: string } => (typeof req.body?.tab === "string" && req.body.tab ? { tab: req.body.tab } : {});
  const personInput = (req: Request): { text?: string; key?: string } | null => {
    const text = typeof req.body?.text === "string" ? req.body.text : undefined;
    const key = typeof req.body?.key === "string" ? req.body.key : undefined;
    return text || key ? { ...(text ? { text } : {}), ...(key ? { key } : {}) } : null;
  };
  router.post("/browser/input", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    if (!context.tabs) { res.status(404).json({ error: "not_found" }); return; }
    const input = personInput(req);
    if (!input) { res.status(400).json({ error: "empty_input" }); return; }
    const out = await context.tabs.input(input);
    res.status(out.status).json(out.body);
  }));
  // The person's own tabs (links opened from a reply): only ever the "person" key.
  const personTab = (req: Request): string => String((req.method === "GET" ? req.query.tab : req.body?.tab) ?? "");
  router.get("/browser/person/screenshot", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const shot = context.tabs ? await context.tabs.screenshot(PERSON_KEY, personTab(req)) : null;
    if (!shot) { res.status(404).json({ error: "not_found" }); return; }
    res.setHeader("Cache-Control", "no-store");
    res.type(shot.mimeType).send(Buffer.from(shot.data, "base64"));
  }));
  router.post("/browser/person/input", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    if (!context.tabs) { res.status(404).json({ error: "not_found" }); return; }
    const input = personInput(req);
    if (!input) { res.status(400).json({ error: "empty_input" }); return; }
    const out = await context.tabs.input({ ...input, task: PERSON_KEY, tab: personTab(req) });
    res.status(out.status).json(out.body);
  }));
  router.post("/browser/person/pointer", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    if (!context.tabs) { res.status(404).json({ error: "not_found" }); return; }
    const action = req.body?.action;
    if (action !== "click" && action !== "scroll" && action !== "back" && action !== "focus") { res.status(400).json({ error: "bad_action" }); return; }
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const out = await context.tabs.pointer({ task: PERSON_KEY, tab: personTab(req), action, x: num(req.body?.x), y: num(req.body?.y), dy: num(req.body?.dy) });
    res.status(out.status).json(out.body);
  }));
  // The person's overview of every page open in their browser: which, a preview of each, and switching to one.
  router.get("/browser/overview", requireKind("primary"), requireSession, asyncHandler(async (_req, res) => {
    const pages = context.tabs?.overview ? await context.tabs.overview() : null;
    if (!pages) { res.status(503).json({ error: "unavailable", message: t().http.browser.unavailable }); return; }
    res.setHeader("Cache-Control", "no-store");
    res.json({ pages });
  }));
  router.get("/browser/overview/shot", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const shot = context.tabs?.overviewShot ? await context.tabs.overviewShot(String(req.query.target ?? "")) : null;
    if (!shot) { res.status(404).json({ error: "not_found" }); return; }
    res.setHeader("Cache-Control", "no-store");
    res.type(shot.mimeType).send(Buffer.from(shot.data, "base64"));
  }));
  router.post("/browser/overview/front", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    if (!context.tabs?.front) { res.status(404).json({ error: "not_found" }); return; }
    const out = await context.tabs.front(String((req.body as { target?: unknown } | undefined)?.target ?? ""));
    res.status(out.status).json(out.body);
  }));
  router.post("/browser/overview/close", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    if (!context.tabs?.closePage) { res.status(404).json({ error: "not_found" }); return; }
    const out = await context.tabs.closePage(String((req.body as { target?: unknown } | undefined)?.target ?? ""));
    res.status(out.status).json(out.body);
  }));
  router.post("/browser/person/close", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    if (!context.tabs) { res.status(404).json({ error: "not_found" }); return; }
    const out = await context.tabs.close(personTab(req));
    res.status(out.status).json(out.body);
  }));
  router.post("/tasks/:id/browser/input", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const task = taskBrowserKey(req);
    if (!task || !context.tabs) { res.status(404).json({ error: "not_found" }); return; }
    const input = personInput(req);
    if (!input) { res.status(400).json({ error: "empty_input" }); return; }
    const out = await context.tabs.input({ ...input, task, ...heldTab(req) });
    res.status(out.status).json(out.body);
  }));
  router.post("/tasks/:id/browser/pointer", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const task = taskBrowserKey(req);
    if (!task || !context.tabs) { res.status(404).json({ error: "not_found" }); return; }
    const action = req.body?.action;
    if (action !== "click" && action !== "scroll" && action !== "back" && action !== "focus") { res.status(400).json({ error: "bad_action" }); return; }
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const out = await context.tabs.pointer({ task, ...heldTab(req), action, x: num(req.body?.x), y: num(req.body?.y), dy: num(req.body?.dy) });
    res.status(out.status).json(out.body);
  }));
  router.post("/tasks/:id/browser/control", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const key = taskBrowserKey(req);
    const action = req.body?.action;
    if (!key || !context.tabs) { res.status(404).json({ error: "not_found" }); return; }
    if (action !== "take" && action !== "release") { res.status(400).json({ error: "bad_action" }); return; }
    const held = action === "release" ? (await context.tabs.list(key)).filter((t) => t.holder === "human") : [];
    let tab = await context.tabs.control(key, String(req.body?.tab ?? ""), action);
    // The card may still show a tab the agent has since replaced, or memory closed. Handing back
    // means every tab of this task the person holds, so the agent never waits on one that is gone.
    if (!tab && action === "release") {
      const own = await context.tabs.list(key);
      for (const held of own.filter((t) => t.holder === "human")) tab = (await context.tabs.control(key, held.id, "release")) ?? tab;
      tab ??= own.find((t) => t.request) ?? own[0] ?? null;
    }
    if (!tab) { res.status(404).json({ error: "tab_not_found", message: t().http.browser.tabGone }); return; }
    track(req, action === "take" ? "browser_takeover" : "browser_handback");
    if (held.length) continueAfterHandBack(req, (held.find((t) => t.id === tab!.id) ?? held[0]!).url);
    res.json({ tab });
  }));
  // A task's page on the AI's Chrome on the user's Mac (UserBrowserGateway): its picture, and the person taking it over or handing it back.
  router.get("/tasks/:id/user-browser/screenshot", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const key = taskBrowserKey(req);
    const shot = key && context.userBrowser ? await context.userBrowser.screenshot(ctxOf(req).session!.ownerId, key) : null;
    if (!shot) { res.status(404).json({ error: "not_found" }); return; }
    res.setHeader("Cache-Control", "no-store");
    res.type(shot.type).send(shot.body);
  }));
  router.post("/tasks/:id/user-browser/control", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const key = taskBrowserKey(req);
    const action = req.body?.action;
    if (action !== "take" && action !== "release") { res.status(400).json({ error: "bad_action" }); return; }
    const held = key && action === "release" ? context.userBrowser?.view(ctxOf(req).session!.ownerId, key)?.holder === "human" : false;
    const view = key && context.userBrowser ? await context.userBrowser.control(ctxOf(req).session!.ownerId, key, action) : null;
    if (!view) { res.status(404).json({ error: "not_found" }); return; }
    track(req, action === "take" ? "user_browser_takeover" : "user_browser_handback");
    if (held) continueAfterHandBack(req, view.url || null);
    res.json({ userBrowser: view });
  }));
  // The workspace's Mac Terminal: whether the terminal on the account's Mac is on (only the app on that Mac switches it).
  router.get("/mac-shell/status", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(context.macShell ? await context.macShell.status(ctxOf(req).session!.ownerId) : { state: "unlinked" });
  }));
  // The workspace's Mac browser: every page of the AI's Chrome on the account's Mac, and pages the person opens there themselves.
  router.get("/user-browser/pages", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    if (!context.userBrowser) { res.json({ state: "unlinked", pages: [] }); return; }
    const { state, pages } = await context.userBrowser.macPages(ctxOf(req).session!.ownerId);
    const taskOf = db.prepare(`SELECT id, title FROM tasks WHERE COALESCE(execution_conversation_id, conversation_id)=? ORDER BY created_at DESC LIMIT 1`);
    res.setHeader("Cache-Control", "no-store");
    res.json({
      state,
      pages: pages.map(({ taskKey, ...page }) => {
        const task = taskKey ? (taskOf.get(taskKey) as { id: string; title: string } | undefined) : undefined;
        return { ...page, task: task ? { id: task.id, title: task.title } : null };
      }),
    });
  }));
  router.post("/user-browser/pages", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const url = String(req.body?.url ?? "").trim();
    if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 2000) { res.status(400).json({ error: "bad_url", message: t().http.browser.badUrl }); return; }
    if (!context.userBrowser) { res.status(404).json({ error: "not_found" }); return; }
    try {
      res.json({ page: await context.userBrowser.openMacPage(ctxOf(req).session!.ownerId, url) });
    } catch (err) {
      res.status(502).json({ error: "unavailable", message: err instanceof Error ? err.message : String(err) });
    }
  }));
  router.delete("/user-browser/pages/:id", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const id = Number(param(req, "id"));
    if (!context.userBrowser || !Number.isInteger(id) || id <= 0) { res.status(404).json({ error: "not_found" }); return; }
    try {
      if (!(await context.userBrowser.closeMacPage(ctxOf(req).session!.ownerId, id))) { res.status(409).json({ error: "in_use", message: t().http.browser.pageInUse }); return; }
      res.json({ ok: true });
    } catch (err) {
      res.status(502).json({ error: "unavailable", message: err instanceof Error ? err.message : String(err) });
    }
  }));
  // The person answers a task's sign-in request from the vault: a saved account, or one typed here
  // (saved unless they say not to). The account goes into the page; the response only says what happened.
  router.post("/tasks/:id/browser/login", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const key = taskBrowserKey(req);
    const tab = key && context.tabs ? (await context.tabs.list(key)).find((t) => t.id === String(req.body?.tab ?? "")) : undefined;
    if (!tab || ctxOf(req).session!.ownerId !== (cfg.runtimeUserId ?? "owner_1")) { res.status(404).json({ error: "tab_not_found", message: t().http.browser.tabGone }); return; }
    res.setHeader("Cache-Control", "no-store");
    try {
      const out = await vaultLogin(context, tab, { entryId: req.body?.entryId, username: req.body?.username, password: req.body?.password, save: req.body?.save, method: req.body?.method });
      if (out.ok) res.json({ result: out.result, ...(out.error ? { error: out.error } : {}) });
      else res.status(out.status).json({ error: out.error, message: out.message });
    } catch (err) {
      if (!(err instanceof VaultError)) throw err;
      res.status(err.status).json({ error: err.code, message: err.message });
    }
  }));
}
