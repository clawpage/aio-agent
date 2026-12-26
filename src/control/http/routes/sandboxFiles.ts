import type { Request, Response } from "express";
import type { AppContext } from "../../context.js";
import { requireWorkspaceFilePath } from "../../documents/paths.js";
import { DocumentError } from "../../documents/service.js";
import { t } from "../../i18n/index.js";

/** Outcome of a sandbox shell command, including the case where it never finished. */
export interface ShellOutcome {
  ok: boolean;
  status: string;
  exitCode: number | null;
  output: string;
  message?: string;
}

/**
 * Interpret a `/v1/shell/exec` payload. A `success: true` envelope only means the
 * request was accepted: the command itself may have failed or still be running.
 */
export function interpretShellResult(payload: unknown): ShellOutcome {
  const root = (payload ?? {}) as { success?: boolean; message?: string; data?: Record<string, unknown> | null };
  if (root.success === false) {
    return { ok: false, status: "rejected", exitCode: null, output: "", message: root.message ?? t().http.files.commandRejected };
  }
  const data = root.data ?? {};
  const status = String(data.status ?? "unknown");
  const rawExit = data.exit_code;
  const exitCode = typeof rawExit === "number" ? rawExit : null;
  const output = typeof data.output === "string" ? data.output : "";
  if (status === "running") {
    return { ok: false, status, exitCode, output, message: t().http.files.commandRunning };
  }
  if (status !== "completed") {
    return { ok: false, status, exitCode, output, message: t().http.files.commandStatus(status) };
  }
  if (exitCode !== 0) {
    return { ok: false, status, exitCode, output, message: t().http.files.commandExit(exitCode) };
  }
  return { ok: true, status, exitCode, output };
}

/** Detect the structured FileOperationError that file endpoints may return in `data`. */
export function fileOperationError(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const record = data as { error_type?: unknown; message?: unknown };
  if (typeof record.error_type === "string" && record.error_type) {
    return typeof record.message === "string" && record.message ? record.message : record.error_type;
  }
  return null;
}

/** Sandbox paths must be absolute container paths; the host filesystem is never touched. */
export function requireAbsoluteSandboxPath(input: string): { ok: true; path: string } | { ok: false; message: string } {
  const value = input.trim();
  if (!value) return { ok: false, message: t().http.files.missingPath };
  if (!value.startsWith("/")) return { ok: false, message: t().http.files.relativePath };
  if (value.includes("\u0000") || value.includes("\n")) return { ok: false, message: t().http.files.badChars };
  const parts: string[] = [];
  for (const segment of value.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return { ok: true, path: `/${parts.join("/")}` };
}

/** Single-quote a path for the sandbox shell so it cannot break out of the argv. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Sandbox requests, commands and paths, shared by the file and document routes. */
export function sandboxFileHelpers(context: AppContext) {
  const { cfg, container, log } = context;

  // ------------------------------------------------------- sandbox helpers

  const sandboxFetch = async (pathname: string, init: RequestInit = {}, timeoutMs = 60_000) => {
    return await container.fetch(pathname, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /**
   * Run a command in the sandbox and wait (bounded) for a final result. Never
   * reports success while the process is still running or when the exit code is
   * non-zero.
   */
  const runSandboxCommand = async (command: string, timeoutMs = cfg.sandbox.fileOpTimeoutMs): Promise<ShellOutcome> => {
    const res = await sandboxFetch("/v1/shell/exec", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command, exec_dir: "/home/gem" }),
    });
    const payload = (await res.json()) as { data?: { session_id?: string } };
    const sessionId = String(payload?.data?.session_id ?? "");
    let outcome = interpretShellResult(payload);
    const deadline = Date.now() + timeoutMs;
    while (!outcome.ok && outcome.status === "running" && sessionId && Date.now() < deadline) {
      await sleep(400);
      const view = await sandboxFetch("/v1/shell/view", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ session_id: sessionId }),
      });
      const viewJson = (await view.json()) as { success?: boolean; data?: Record<string, unknown> };
      if (viewJson.success && viewJson.data) outcome = interpretShellResult({ success: true, data: viewJson.data });
      else break;
    }
    return outcome;
  };
  /** Confirm the sandbox's view of a path: exists + isDirectory, or absent. */
  const statSandboxPath = async (target: string): Promise<{ exists: boolean; isDirectory: boolean }> => {
    const res = await sandboxFetch("/v1/file/list", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: target }),
    });
    const json = (await res.json()) as { success?: boolean; data?: Record<string, unknown> | null };
    if (!json.success || !json.data) return { exists: false, isDirectory: false };
    return { exists: true, isDirectory: true };
  };
  // -------------------------------------------------- documents (sandbox tools)

  /**
   * Every document path is validated twice: lexically here (absolute, inside the
   * workspace root, no traversal/control characters/`-` segments) and again
   * inside the container via `realpath`, so a symlink that points outside the
   * workspace is refused even when the lexical path looked valid.
   */
  const checkedDocumentPath = (input: string): string => {
    const checked = requireWorkspaceFilePath(input, cfg.sandbox.containerWorkspaceDir);
    if (!checked.ok) throw new DocumentError("outside_workspace", checked.message, 400);
    return checked.path;
  };
  const documentHandler =
    (fn: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response): Promise<void> => {
      try {
        await fn(req, res);
      } catch (err) {
        if (err instanceof DocumentError) {
          res.status(err.status).json({ error: err.code, message: err.message });
          return;
        }
        log.error("document endpoint failed", { url: req.url, error: err instanceof Error ? err.message : String(err) });
        res.status(502).json({ error: "document_failed", message: t().http.files.documentsUnavailable });
      }
    };
  return { sandboxFetch, runSandboxCommand, statSandboxPath, checkedDocumentPath, documentHandler };
}
