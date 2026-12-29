import { createContext, useContext, useEffect, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { openDeviceBrowser } from "../deviceBrowser";
import { locale, t } from "../i18n";
import { pathUser } from "../userPath";
import { downloadFile } from "../saveFile";
import { streamMicrophone } from "../voice";
import type { WidgetSpec } from "../widgetBlocks";

/**
 * Where a widget's `send` and `attach` put their text and files: the main session's
 * composer, filled but not sent, so the person confirms it. Without a provider they do nothing.
 */
export const WidgetComposer = createContext<{ fill(text: string): void; attach(file: File): void } | null>(null);

const MIN_HEIGHT = 60;
const MAX_HEIGHT = 1600;
const START_HEIGHT = 160;
/** A frame that has not said `ready` by then is shown as failed. */
const READY_TIMEOUT_MS = 12_000;
const MAX_CALLS = 4;
const MAX_SEND = 4000;
const MAX_FILE_BYTES = 100 * 1024 * 1024;

const clamp = (h: number) => Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(h)));

/** The console theme as concrete values, for a frame that cannot read our CSS. */
function widgetTheme() {
  const root = getComputedStyle(document.documentElement);
  const token = (name: string) => root.getPropertyValue(name).trim();
  return {
    mode: document.documentElement.dataset.theme === "light" ? "light" : "dark",
    vars: {
      "--aio-bg": token("--bg"),
      "--aio-surface": token("--bg-soft"),
      "--aio-text": token("--text"),
      "--aio-muted": token("--text-dim"),
      "--aio-border": token("--border"),
      "--aio-accent": token("--ai"),
      "--aio-attention": token("--you"),
      "--aio-success": token("--done"),
      "--aio-danger": token("--error"),
      "--aio-font": getComputedStyle(document.body).fontFamily,
      "--aio-radius": token("--radius-card"),
    },
  };
}

type Message = { aio: string; [key: string]: unknown };

/**
 * A ```widget block from a message: a component an executor published for this
 * account, running in a sandboxed frame on the workspace origin (an opaque
 * origin to us). It is loaded only when it nears the screen. The frame talks to
 * the console by postMessage: it gets the block's data and the theme, sizes
 * itself, asks the account's model or fetches a page through the server, fills
 * the composer, saves a file and opens web links. The microphone is opened here,
 * once the person allows it on the card, and its sound handed to the frame:
 * browsers never give one to an opaque origin. Nothing else from the frame is acted on.
 */
export function WidgetCard({ spec }: { spec: WidgetSpec }) {
  const box = useRef<HTMLElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [near, setNear] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [height, setHeight] = useState(START_HEIGHT);
  const [mic, setMic] = useState<"off" | "asking" | "on">("off");
  /** What the bar's buttons do for the request on the card now. */
  const micActions = useRef({ allow: () => {}, stop: () => {} });
  const micBar = useRef<HTMLDivElement>(null);
  const composer = useContext(WidgetComposer);
  // The message handler reads the latest of these without being re-attached.
  const latest = useRef({ spec, composer });
  latest.current = { spec, composer };
  const calls = useRef(0);
  const ready = useRef(false);

  useEffect(() => {
    const el = box.current;
    if (!el || typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const seen = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setNear(true); seen.disconnect(); }
    }, { rootMargin: "300px 0px" });
    seen.observe(el);
    return () => seen.disconnect();
  }, []);

  useEffect(() => {
    if (!near) return;
    let live = true;
    ready.current = false;
    setState("loading");
    setSrc(null);
    api.ticket(`/widgets/${spec.component}/`).then((ticket) => { if (live) setSrc(ticket.url); }).catch(() => { if (live) setState("failed"); });
    return () => { live = false; };
  }, [near, spec.component]);

  useEffect(() => {
    if (!src) return;
    const timer = window.setTimeout(() => { if (!ready.current) setState("failed"); }, READY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [src]);

  useEffect(() => {
    if (!src) return;
    // The frame's origin is opaque ("null"), so it can only be addressed with "*"; what goes out is what the message already shows.
    const post = (message: Message) => frame.current?.contentWindow?.postMessage(message, "*");
    const call = async (id: string, op: unknown, args: Record<string, unknown>) => {
      if (calls.current >= MAX_CALLS) { post({ aio: "result", id, ok: false, error: { code: "BUSY", message: t.cards.widget.busy } }); return; }
      if (op !== "ai" && op !== "decide" && op !== "fetch") { post({ aio: "result", id, ok: false, error: { code: "BAD_OP", message: t.cards.widget.callFailed } }); return; }
      calls.current++;
      try {
        const name = latest.current.spec.component;
        const value = op === "ai" ? await api.widgetAi(name, args) : op === "decide" ? await api.widgetDecide(name, args) : await api.widgetFetch(name, args);
        post({ aio: "result", id, ok: true, value });
      } catch (err) {
        const error = err instanceof ApiError
          ? { code: err.code && err.code !== "error" ? err.code : "FAILED", message: err.message }
          : { code: "FAILED", message: t.cards.widget.callFailed };
        post({ aio: "result", id, ok: false, error });
      } finally {
        calls.current--;
      }
    };
    // One request or recording at a time; `allowed` lasts as long as this card is on the page.
    let allowed = false;
    let micId: string | null = null;
    let release: (() => void) | null = null;
    /** Ends what is going on; `error` tells the frame why, null when the frame itself asked. */
    const endMic = (error: string | null) => {
      if (micId && error) post({ aio: "mic-end", id: micId, error });
      micId = null;
      release?.();
      release = null;
      setMic("off");
    };
    const openMic = async (id: string) => {
      allowed = true;
      setMic("on");
      try {
        const live = await streamMicrophone(
          (samples) => { if (micId === id) frame.current?.contentWindow?.postMessage({ aio: "mic-audio", id, samples }, "*", [samples.buffer]); },
          () => { if (micId === id) endMic("NotReadableError"); },
        );
        if (micId !== id) { live.stop(); return; }
        release = live.stop;
        post({ aio: "mic-open", id, rate: live.rate });
      } catch (err) {
        if (micId === id) endMic(err instanceof DOMException ? err.name : "NotReadableError");
      }
    };
    const file = (data: Message): File | null => {
      if (!(data.blob instanceof Blob) || !data.blob.size || data.blob.size > MAX_FILE_BYTES) return null;
      const name = typeof data.name === "string" ? data.name.replace(/[\\/\0-\x1f]/g, "_").trim().slice(0, 120) : "";
      return new File([data.blob], name || "file", { type: data.blob.type.split(";")[0] });
    };
    const onMessage = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = event.data as Message | null;
      if (!data || typeof data !== "object" || typeof data.aio !== "string") return;
      switch (data.aio) {
        case "ready": {
          ready.current = true;
          setState("ready");
          const { spec: current } = latest.current;
          const username = pathUser() ?? "";
          post({ aio: "init", data: current.data, title: current.title, theme: widgetTheme(), user: { username, name: username }, locale });
          return;
        }
        case "resize":
          if (typeof data.height === "number" && Number.isFinite(data.height)) setHeight(clamp(data.height));
          return;
        case "call":
          if (typeof data.id !== "string" || !data.id) return;
          void call(data.id, data.op, data.args && typeof data.args === "object" && !Array.isArray(data.args) ? data.args as Record<string, unknown> : {});
          return;
        case "send": {
          const text = typeof data.text === "string" ? data.text.trim().slice(0, MAX_SEND) : "";
          if (text) latest.current.composer?.fill(text);
          return;
        }
        case "attach": {
          const item = file(data);
          if (item) latest.current.composer?.attach(item);
          return;
        }
        case "save": {
          const item = file(data);
          if (item) downloadFile(item, item.name);
          return;
        }
        case "mic": {
          if (typeof data.id !== "string" || !data.id) return;
          const id = data.id;
          endMic("AbortError");
          micId = id;
          micActions.current = { allow: () => { if (micId === id) void openMic(id); }, stop: () => endMic("NotAllowedError") };
          if (allowed) void openMic(id); else setMic("asking");
          return;
        }
        case "mic-stop":
          if (data.id === micId) endMic(null);
          return;
        case "open":
          if (typeof data.url === "string" && /^https?:\/\//i.test(data.url)) openDeviceBrowser(data.url);
          return;
      }
    };
    window.addEventListener("message", onMessage);
    // The theme switch rewrites <html data-theme>; a ready frame repaints in the new colors.
    const theme = new MutationObserver(() => { if (ready.current) post({ aio: "theme", theme: widgetTheme() }); });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      endMic(null);
      window.removeEventListener("message", onMessage);
      theme.disconnect();
    };
  }, [src]);

  // The widget's own button may be far down a tall card: the question must be on the screen.
  useEffect(() => { if (mic === "asking") micBar.current?.scrollIntoView({ block: "nearest" }); }, [mic]);

  const label = t.cards.widget.label(spec.title ?? spec.component);
  return (
    <figure ref={box} className="widget-card" aria-label={label} data-widget={spec.component}>
      {spec.title && <figcaption className="widget-title">{spec.title}</figcaption>}
      {state === "failed"
        ? <div className="widget-failed">
            <p className="muted tiny" role="status">{t.cards.widget.failed}</p>
            <details>
              <summary className="tiny">{t.cards.widget.data}</summary>
              <pre>{JSON.stringify(spec.data, null, 2)}</pre>
            </details>
          </div>
        : <div className="widget-stage" style={{ height }}>
            {src && <iframe
              ref={frame}
              src={src}
              title={label}
              sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms"
              referrerPolicy="no-referrer"
              style={{ height }}
            />}
            {state === "loading" && <div className="widget-status muted tiny">{t.cards.widget.loading}</div>}
          </div>}
      {mic !== "off" && <div ref={micBar} className="widget-mic" role={mic === "asking" ? "group" : "status"}>
        <span>{mic === "asking" ? t.cards.widget.micAsk : t.cards.widget.micOn}</span>
        <button type="button" className="ghost tiny" onClick={() => micActions.current.stop()}>{mic === "asking" ? t.cards.widget.micDeny : t.cards.widget.micStop}</button>
        {mic === "asking" && <button type="button" className="primary tiny" onClick={() => micActions.current.allow()}>{t.cards.widget.micAllow}</button>}
      </div>}
    </figure>
  );
}
