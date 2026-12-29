import { createHmac } from "node:crypto";

/** The private bucket's Worker (deploy/files-worker) and the key it checks links with: see docs/FEATURES.md "附件直传直取". */
export interface ObjectStoreConfig { url: string; signingKey: string }

/**
 * Signs links to the bucket. The key never leaves the control plane: a browser or a sandbox only gets a link
 * good for one object, one method and a limited time.
 */
export class ObjectStore {
  readonly #cfg: ObjectStoreConfig;
  constructor(cfg: ObjectStoreConfig) { this.#cfg = cfg; }

  /** An opaque folder per account, so a link says nothing about whose file it is. */
  folder(userId: string): string {
    return createHmac("sha256", this.#cfg.signingKey).update(`account:${userId}`).digest("hex").slice(0, 24);
  }

  /** `size`: the exact bytes a PUT must have. `type`: what a GET answers as. `name`: a GET saves under this name. */
  sign(method: "GET" | "PUT" | "HEAD" | "DELETE", key: string, seconds: number, opts: { size?: number; type?: string; name?: string } = {}): string {
    let expires = Math.floor(Date.now() / 1000) + seconds;
    // A link asked for again within the hour is the same link, so the browser's own cache knows it.
    if (seconds >= 3600) expires = Math.ceil(expires / 3600) * 3600;
    const parts = [method, key, String(expires), opts.size === undefined ? "" : String(opts.size), opts.type ?? "", opts.name ?? ""];
    const signature = createHmac("sha256", this.#cfg.signingKey).update(parts.map(encodeURIComponent).join("\n")).digest("hex");
    const query = new URLSearchParams({ e: parts[2]!, ...(parts[3] ? { n: parts[3] } : {}), ...(parts[4] ? { t: parts[4] } : {}), ...(parts[5] ? { d: parts[5] } : {}), s: signature });
    return `${this.#cfg.url}/${key}?${query}`;
  }

  /** The stored object's content type, or null when it is not there (or the store does not answer). */
  async head(key: string): Promise<string | null> {
    const res = await fetch(this.sign("HEAD", key, 60), { method: "HEAD", signal: AbortSignal.timeout(3_000) }).catch(() => null);
    return res?.ok ? res.headers.get("content-type") ?? "application/octet-stream" : null;
  }

  async remove(key: string): Promise<void> {
    await fetch(this.sign("DELETE", key, 60), { method: "DELETE", signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  }
}
