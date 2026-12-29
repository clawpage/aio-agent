/**
 * Attachments straight to and from object storage (Cloudflare R2), by links the control plane signs: the bytes do not
 * pass through the tunnel and the control plane. It is only ever a shortcut: when a link does not work on this
 * network, the same file goes the ordinary way and the shortcut is left alone for a while.
 */
const REST_MS = 10 * 60_000;
/** Nothing sent or received for this long: the link does not work here. */
const STALL_MS = 8_000;
let restUntil = 0;

export const cdnUsable = (): boolean => Date.now() >= restUntil;
const giveUp = () => { restUntil = Date.now() + REST_MS; };

/** For a link the browser follows on its own (a download, a player): the server may answer with a signed link. */
export const viaCdn = (url: string): string => (cdnUsable() ? `${url}&cdn=1` : url);

/** A player's address stays the same while it plays: changing it would start the file over. */
const mediaUrls = new Map<string, string>();
export function mediaViaCdn(url: string): string {
  let chosen = mediaUrls.get(url);
  if (!chosen) mediaUrls.set(url, chosen = viaCdn(url));
  return chosen;
}
/** A player could not use its address: true when that went through a signed link, and its address no longer does. */
export function mediaFailed(src: string): boolean {
  for (const [url, chosen] of mediaUrls) if (chosen !== url && src.endsWith(chosen)) { mediaUrls.set(url, url); return true; }
  return false;
}

/** The bytes behind a signed link, or null when they did not come. */
export async function cdnFetch(url: string): Promise<Blob | null> {
  const stop = new AbortController();
  let timer = window.setTimeout(() => stop.abort(), STALL_MS);
  const alive = () => { window.clearTimeout(timer); timer = window.setTimeout(() => stop.abort(), STALL_MS); };
  try {
    const res = await fetch(url, { credentials: "omit", signal: stop.signal });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const parts: BlobPart[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      alive();
      parts.push(value as Uint8Array<ArrayBuffer>);
    }
    return new Blob(parts, { type: res.headers.get("content-type") ?? "" });
  } catch {
    giveUp();
    return null;
  } finally { window.clearTimeout(timer); }
}

/** Send a file to a signed link; false when it did not get there. */
export function cdnPut(url: string, file: File): Promise<boolean> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    let timer = 0;
    const settle = (ok: boolean) => { window.clearTimeout(timer); if (!ok) giveUp(); resolve(ok); };
    const alive = (ms = STALL_MS) => { window.clearTimeout(timer); timer = window.setTimeout(() => xhr.abort(), ms); };
    xhr.open("PUT", url);
    xhr.upload.addEventListener("progress", () => alive());
    // All sent: what is left is the store's own answer.
    xhr.upload.addEventListener("load", () => alive(30_000));
    xhr.addEventListener("load", () => settle(xhr.status === 200));
    xhr.addEventListener("error", () => settle(false));
    xhr.addEventListener("abort", () => settle(false));
    alive(15_000);
    xhr.send(file);
  });
}
