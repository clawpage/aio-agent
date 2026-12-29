import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseHttpUrl } from "../../aio/client.js";
import { fileKind } from "../../analytics.js";
import type { AppContext } from "../../context.js";
import { t } from "../../i18n/index.js";
import { exitTerminal, TERMINAL_ID, TerminalRegistry } from "../../terminals.js";
import { requireWorkspaceFilePath } from "../../documents/paths.js";
import { ObjectStore } from "../../objects.js";
import { ctxOf, asyncHandler, requireKind, requireSession, workspaceOrigin, tracker } from "./route.js";
import { fileOperationError, requireAbsoluteSandboxPath, shellQuote, sandboxFileHelpers } from "./sandboxFiles.js";

function summarize(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  const json = JSON.stringify(value);
  if (json.length <= 4000) return value;
  return { truncated: true, length: json.length, preview: json.slice(0, 4000) };
}

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const UPLOAD_LINK_SECONDS = 600;
/** In the sandbox: download the upload beside its place, check its size, then put it there in one step. */
const TAKE_UPLOAD = `set -e
[ -z "$4" ] || mkdir -p -- "$(dirname -- "$2")"
part="$2.part"
trap 'rm -f -- "$part"' EXIT
curl -fsS --retry 2 --max-time 60 -o "$part" -- "$1"
[ "$(($(wc -c < "$part")))" = "$3" ]
mv -- "$part" "$2"
`;

/** The sandbox's files, terminals and capabilities. */
export function filesRoutes(router: Router, context: AppContext): void {
  const { cfg, aio, container, db } = context;
  const track = tracker(context);
  const { sandboxFetch, runSandboxCommand, statSandboxPath, checkedDocumentPath, documentHandler } = sandboxFileHelpers(context);

  // ----------------------------------------------------------- capabilities

  router.get(
    "/capabilities",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      const [inventory, mcpServers, skills, jupyter, code] = await Promise.all([
        aio.buildInventory(),
        aio.mcpServers(),
        aio.skills(),
        aio.jupyterInfo(),
        aio.codeInfo(),
      ]);
      res.json({
        inventory,
        mcpServers,
        skills,
        jupyter: summarize(jupyter),
        code: summarize(code),
        workspaceOrigin: workspaceOrigin(ctxOf(_req), cfg),
      });
    }),
  );
  /** File manager: all paths are sandbox paths, validated as absolute. */
  router.get(
    "/files/list",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.query.path ?? cfg.sandbox.containerWorkspaceDir));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      const upstream = await sandboxFetch("/v1/file/list", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: checked.path }),
      });
      const json = (await upstream.json()) as { success?: boolean; data?: unknown; message?: string };
      const opError = fileOperationError(json.data);
      if (!json.success || opError) {
        res.status(502).json({ error: "list_failed", message: opError ?? json.message ?? t().http.files.listFailed });
        return;
      }
      res.json(json.data);
    }),
  );
  router.get(
    "/files/read",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.query.path ?? ""));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      const upstream = await sandboxFetch("/v1/file/read", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: checked.path }),
      });
      const json = (await upstream.json()) as { success?: boolean; data?: { content?: string }; message?: string };
      const opError = fileOperationError(json.data);
      if (!json.success || opError) {
        res.status(502).json({ error: "read_failed", message: opError ?? json.message ?? t().http.files.readFailed });
        return;
      }
      res.json({ path: checked.path, content: json.data?.content ?? "" });
    }),
  );
  router.post(
    "/files/write",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.body?.path ?? ""));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      const content = typeof req.body?.content === "string" ? req.body.content : "";
      const upstream = await sandboxFetch("/v1/file/write", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ file: checked.path, content }),
      });
      const json = (await upstream.json()) as { success?: boolean; data?: unknown; message?: string };
      const opError = fileOperationError(json.data);
      if (!json.success || opError) {
        res.status(502).json({ error: "write_failed", message: opError ?? json.message ?? t().http.files.writeFailed });
        return;
      }
      res.json({ ok: true, path: checked.path });
    }),
  );
  router.post(
    "/files/delete",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.body?.path ?? ""));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      if (checked.path === "/" || checked.path === cfg.sandbox.containerWorkspaceDir) {
        res.status(400).json({ error: "bad_path", message: t().http.files.rootDelete });
        return;
      }
      // The pinned image has no unlink endpoint, so deletion runs inside the sandbox shell.
      const outcome = await runSandboxCommand(`rm -rf -- ${shellQuote(checked.path)}`);
      if (!outcome.ok) {
        res.status(502).json({ error: "delete_failed", message: outcome.message ?? t().http.files.deleteFailed, detail: outcome.output.slice(0, 500) });
        return;
      }
      const stillThere = await statSandboxPath(checked.path);
      if (stillThere.exists) {
        res.status(502).json({ error: "delete_unverified", message: t().http.files.deleteUnverified });
        return;
      }
      res.json({ ok: true, path: checked.path });
    }),
  );
  router.post(
    "/files/mkdir",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.body?.path ?? ""));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      const outcome = await runSandboxCommand(`mkdir -p -- ${shellQuote(checked.path)}`);
      if (!outcome.ok) {
        res.status(502).json({ error: "mkdir_failed", message: outcome.message ?? t().http.files.mkdirFailed, detail: outcome.output.slice(0, 500) });
        return;
      }
      const stat = await statSandboxPath(checked.path);
      if (!stat.exists || !stat.isDirectory) {
        res.status(502).json({ error: "mkdir_unverified", message: t().http.files.mkdirUnverified });
        return;
      }
      res.json({ ok: true, path: checked.path });
    }),
  );
  router.get(
    "/files/download",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = requireAbsoluteSandboxPath(String(req.query.path ?? ""));
      if (!checked.ok) {
        res.status(400).json({ error: "bad_path", message: checked.message });
        return;
      }
      const file = requireWorkspaceFilePath(checked.path, cfg.sandbox.containerWorkspaceDir);
      if (req.query.cdn === "1" && file.ok) {
        const link = await context.documents.fileLink(file.path, { download: file.path.slice(file.path.lastIndexOf("/") + 1) });
        if (link) {
          track(req, "file_download", { kind: fileKind(checked.path) });
          res.setHeader("Cache-Control", "no-store");
          res.redirect(302, link);
          return;
        }
      }
      // Streamed like /documents/media: a large file is not held in memory, and a client that leaves stops the read.
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.on("close", cancel);
      // Only what kind of file was saved, never its name or path.
      track(req, "file_download", { kind: fileKind(checked.path) });
      try {
        const upstream = await container.fetch(`/v1/file/download?path=${encodeURIComponent(checked.path)}`,
          { method: "GET", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10 * 60_000)]) });
        if (!upstream.ok || !upstream.body) {
          await upstream.body?.cancel();
          res.status(502).json({ error: "download_failed", message: t().http.files.downloadFailed });
          return;
        }
        res.setHeader("Content-Type", upstream.headers.get("content-type") ?? "application/octet-stream");
        for (const key of ["content-disposition", "content-length"]) {
          const value = upstream.headers.get(key); if (value) res.setHeader(key, value);
        }
        await pipeline(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream), res);
      } catch (err) {
        if (res.headersSent || controller.signal.aborted) { res.destroy(); return; }
        throw err;
      } finally { res.off("close", cancel); }
    }),
  );
  // Interactive terminals only: see TerminalRegistry for why the sandbox's own list is not used.
  const terminals = new TerminalRegistry(db);
  router.get("/sandbox/shell-sessions", requireKind("primary"), requireSession,
    asyncHandler(async (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      try {
        const state = await container.inspect();
        const sessions = terminals.list(state.startedAt, state.running).map((t) => ({
          id: t.id, status: "ready", workingDir: cfg.sandbox.containerWorkspaceDir, lastUsedAt: new Date(t.createdAt).toISOString(),
        }));
        res.json({sessions});
      } catch {
        res.status(502).json({error:"sessions_unavailable",message:t().http.sandbox.terminalsUnavailable});
      }
    }),
  );
  router.post("/sandbox/shell-sessions", requireKind("primary"), requireSession,
    asyncHandler(async (_req, res) => {
      // The terminal page attaches only to sessions made here, not to /v1/shell/sessions/create ones.
      const upstream = await sandboxFetch("/v1/shell/terminal-url", {}, 15_000);
      const result = await upstream.json().catch(() => null) as {success?:boolean;data?:unknown}|null;
      let id: string | null = null;
      try { id = typeof result?.data === "string" ? new URL(result.data).searchParams.get("session_id") : null; } catch { id = null; }
      if (!upstream.ok || !result?.success || !id || !TERMINAL_ID.test(id)) { res.status(502).json({message:t().http.sandbox.terminalCreateFailed}); return; }
      terminals.add(id);
      res.status(201).json({id});
    }),
  );
  router.delete("/sandbox/shell-sessions/:id", requireKind("primary"), requireSession,
    asyncHandler(async (req, res) => {
      const id = String(req.params.id);
      if (!TERMINAL_ID.test(id)) { res.status(400).json({message:t().http.sandbox.badTerminal}); return; }
      if (!terminals.has(id)) { res.status(404).json({message:t().http.sandbox.terminalGone}); return; }
      try {
        await exitTerminal(container.upstream(), id);
      } catch {
        res.status(502).json({message:t().http.sandbox.terminalCloseFailed}); return;
      }
      terminals.remove(id);
      res.json({ok:true});
    }),
  );
  const uploadsDir = `${cfg.sandbox.containerWorkspaceDir}/uploads`;
  let uploadsDirReady = false;
  /** Where an upload named `name` goes, or why not. An explicit `dir` must exist already; only the default one is ever created. */
  const uploadTarget = (name: string, dir: unknown): { ok: true; name: string; path: string; own: boolean } | { ok: false; message: string } => {
    const safeName = name.replace(/[^\w.\-()\u4e00-\u9fa5]+/g, "_").slice(-120) || "upload.bin";
    const explicit = typeof dir === "string" && dir.trim() ? dir.trim() : null;
    const checked = requireAbsoluteSandboxPath(explicit ?? uploadsDir);
    if (!checked.ok) return checked;
    // A short random segment prevents two same-millisecond uploads with the same
    // name from overwriting each other.
    return { ok: true, name: safeName, path: `${checked.path === "/" ? "" : checked.path}/${Date.now()}-${randomUUID().slice(0, 8)}-${safeName}`, own: !explicit };
  };
  const uploadKind = (name: string, mime: string) => (/^image\//.test(mime) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(name) ? "image" : "file");

  /**
   * Large attachments skip the control plane: the browser sends the file to object storage with a signed link
   * (this object, this size, ten minutes), then the account's sandbox takes it from there into the workspace.
   * Without object storage `url` is null and the console uses /sandbox/upload.
   */
  const objects = cfg.objects ? new ObjectStore(cfg.objects) : null;
  const incoming = new Map<string, { owner: string; key: string; path: string; own: boolean; name: string; mime: string; size: number; at: number }>();
  router.post("/sandbox/uploads", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name : "";
    const size = Number(req.body?.size);
    if (!name || !Number.isSafeInteger(size) || size <= 0) {
      res.status(400).json({ error: "bad_request", message: t().http.files.uploadMissing });
      return;
    }
    if (size > MAX_UPLOAD_BYTES) {
      res.status(413).json({ error: "too_large", message: t().http.files.uploadTooLarge });
      return;
    }
    const target = uploadTarget(name, req.body?.dir);
    if (!target.ok) {
      res.status(400).json({ error: "bad_path", message: target.message });
      return;
    }
    if (!objects) { res.json({ url: null }); return; }
    for (const [id, old] of incoming) if (Date.now() - old.at > UPLOAD_LINK_SECONDS * 1000) incoming.delete(id);
    const owner = ctxOf(req).session!.ownerId;
    const id = randomUUID();
    const key = `up/${objects.folder(owner)}/${id}`;
    incoming.set(id, { owner, key, path: target.path, own: target.own, name: target.name, mime: String(req.body?.mime ?? ""), size, at: Date.now() });
    // The browser sends no content type of its own, and exactly the size it announced.
    res.json({ id, url: objects.sign("PUT", key, UPLOAD_LINK_SECONDS, { headers: { "content-length": String(size) } }) });
  }));
  router.post("/sandbox/uploads/:id", requireKind("primary"), requireSession, asyncHandler(async (req, res) => {
    const item = incoming.get(String(req.params.id));
    if (!objects || !item || item.owner !== ctxOf(req).session!.ownerId) {
      res.status(404).json({ error: "not_found", message: t().http.files.uploadFailed });
      return;
    }
    const got = await container.execInSandbox(["bash", "-c", TAKE_UPLOAD, "take-upload",
      objects.sign("GET", item.key, 300), item.path, String(item.size), item.own ? "make" : ""], { timeoutMs: 90_000 });
    if (got.code !== 0) {
      context.log.warn("upload not taken from object storage", { bytes: item.size, code: got.code });
      res.status(502).json({ error: "upload_failed", message: t().http.files.uploadFailed });
      return;
    }
    incoming.delete(String(req.params.id));
    void objects.remove(item.key);
    void context.documents.prepareCopies([item.path]).catch(() => undefined);
    res.json({ path: item.path, name: item.name, kind: uploadKind(item.name, item.mime), size: item.size });
  }));

  /**
   * Upload a file into the sandbox through the control plane. The browser never
   * gets a direct sandbox credential; the server relays to the sandbox API.
   */
  router.post(
    "/sandbox/upload",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const name = typeof req.body?.name === "string" ? req.body.name : "";
      const contentBase64 = typeof req.body?.contentBase64 === "string" ? req.body.contentBase64 : "";
      if (!name || !contentBase64) {
        res.status(400).json({ error: "bad_request", message: t().http.files.uploadMissing });
        return;
      }
      const buffer = Buffer.from(contentBase64, "base64");
      if (buffer.byteLength > MAX_UPLOAD_BYTES) {
        res.status(413).json({ error: "too_large", message: t().http.files.uploadTooLarge });
        return;
      }
      const target = uploadTarget(name, req.body?.dir);
      if (!target.ok) {
        res.status(400).json({ error: "bad_path", message: target.message });
        return;
      }
      // Made and checked once: asking the sandbox's shell takes half a second. A failed upload asks again next time.
      if (target.own && !uploadsDirReady) {
        const mkdir = await runSandboxCommand(`mkdir -p -- ${shellQuote(uploadsDir)}`);
        if (!mkdir.ok) {
          res.status(502).json({ error: "mkdir_failed", message: mkdir.message ?? t().http.files.uploadDirFailed, detail: mkdir.output.slice(0, 500) });
          return;
        }
        const dirStat = await statSandboxPath(uploadsDir);
        if (!dirStat.exists || !dirStat.isDirectory) {
          res.status(502).json({ error: "mkdir_unverified", message: t().http.files.uploadDirUnverified });
          return;
        }
        uploadsDirReady = true;
      }
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(buffer)]), target.name);
      form.append("path", target.path);
      const upstream = await container.fetch("/v1/file/upload", {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
      const json = (await upstream.json()) as { success?: boolean; message?: string };
      if (!upstream.ok || json.success === false) {
        uploadsDirReady = false;
        res.status(502).json({ error: "upload_failed", message: json.message ?? t().http.files.uploadFailed });
        return;
      }
      res.json({ path: target.path, name: target.name, kind: uploadKind(target.name, String(req.body?.mime ?? "")), size: buffer.byteLength });
    }),
  );
  router.get(
    "/sandbox/context",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (_req, res) => {
      res.json({ context: await aio.sandboxContext() });
    }),
  );
  /**
   * Open a link in a new tab of the sandbox's real Chromium. Narrow by design:
   * the body only carries a URL, the URL must be http/https without credentials,
   * and this endpoint can never drive any other sandbox API or a host browser.
   */
  router.post(
    "/browser/tabs",
    requireKind("primary"),
    requireSession,
    asyncHandler(async (req, res) => {
      const checked = parseHttpUrl(typeof req.body?.url === "string" ? req.body.url : "");
      if (!checked.ok) {
        res.status(400).json({ error: "bad_url", message: checked.message });
        return;
      }
      // An idle browser may have been released: bring it back before opening anything.
      // Failures answer 503 with the reason (a 502 is replaced by the edge's own page).
      try {
        await context.browser.wake();
      } catch (err) {
        res.status(503).json({ error: "browser_wake_failed", message: err instanceof Error ? err.message : t().http.browser.wakeFailedRetry });
        return;
      }
      // A link the person opens gets a tab of their own, operated from the console
      // like a taken-over task tab; without the tab server it is a plain browser tab.
      if (context.tabs) {
        const opened = await context.tabs.open(checked.url);
        if (opened.status === 200 && opened.body.tab) { res.json({ ok: true, message: t().http.browser.opened, data: null, tab: opened.body.tab }); return; }
      }
      const result = await aio.createBrowserTab(checked.url);
      if (!result.ok) {
        res.status(503).json({ error: "browser_tab_failed", message: t().http.browser.openFailed(result.message) });
        return;
      }
      res.json({ ok: true, message: result.message, data: result.data ?? null });
    }),
  );
  /**
   * Open a workspace HTML page in a tab of the person's own in the sandbox
   * Chromium, shown in the console like an opened link. A page too large for
   * the inline preview, or one that loads its own images, styles and scripts,
   * renders there in full. The file stays inside the sandbox: only its resolved
   * path inside the workspace becomes a file:// address there.
   */
  router.post(
    "/browser/files",
    requireKind("primary"),
    requireSession,
    documentHandler(async (req, res) => {
      const target = checkedDocumentPath(String(req.body?.path ?? ""));
      if (!/\.(html?|xhtml)$/i.test(target)) {
        res.status(415).json({ error: "unsupported", message: t().http.browser.htmlOnly });
        return;
      }
      const stat = await context.documents.stat(target);
      if (!stat.exists || !stat.isFile) {
        res.status(404).json({ error: "not_found", message: t().http.files.notFound });
        return;
      }
      if (!context.tabs) {
        res.status(503).json({ error: "browser_unavailable", message: t().http.browser.sandboxBrowserUnavailable });
        return;
      }
      try {
        await context.browser.wake();
      } catch (err) {
        res.status(503).json({ error: "browser_wake_failed", message: err instanceof Error ? err.message : t().http.browser.wakeFailedRetry });
        return;
      }
      const opened = await context.tabs.open(pathToFileURL(stat.realPath).href);
      if (opened.status !== 200 || !opened.body.tab) {
        res.status(503).json({ error: "browser_tab_failed", message: t().http.browser.openPageFailed });
        return;
      }
      res.json({ ok: true, tab: opened.body.tab });
    }),
  );
}
