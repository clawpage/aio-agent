import { createHash, createHmac } from "node:crypto";

/** An S3-compatible private bucket (Cloudflare R2): see docs/FEATURES.md "附件直传直取". */
export interface ObjectStoreConfig { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string }

const hmac = (key: string | Buffer, text: string) => createHmac("sha256", key).update(text).digest();
/** RFC 3986 encoding, as Signature Version 4 wants it. */
const enc = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Signs links to the bucket. The keys never leave the control plane: a browser or a sandbox only gets a link
 * good for one object, one method and a short time.
 */
export class ObjectStore {
  readonly #cfg: ObjectStoreConfig;
  constructor(cfg: ObjectStoreConfig) { this.#cfg = cfg; }

  /** An opaque folder per account, so a link says nothing about whose file it is. */
  folder(userId: string): string {
    return hmac(this.#cfg.secretAccessKey, `account:${userId}`).toString("hex").slice(0, 24);
  }

  /** `headers`: request headers the link insists on (lower case). `query`: extra parameters, signed too. */
  sign(method: "GET" | "PUT" | "HEAD" | "DELETE", key: string, seconds: number, opts: { headers?: Record<string, string>; query?: Record<string, string>; now?: Date } = {}): string {
    const base = new URL(this.#cfg.endpoint);
    const time = (opts.now ?? new Date()).toISOString().replace(/[-:]|\.\d{3}/g, "");
    const scope = `${time.slice(0, 8)}/auto/s3/aws4_request`;
    const headers = Object.entries({ host: base.host, ...opts.headers }).sort(([a], [b]) => (a < b ? -1 : 1));
    const signed = headers.map(([name]) => name).join(";");
    const query = Object.entries({
      ...opts.query,
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": `${this.#cfg.accessKeyId}/${scope}`,
      "X-Amz-Date": time,
      "X-Amz-Expires": String(seconds),
      "X-Amz-SignedHeaders": signed,
    }).map(([k, v]) => `${enc(k)}=${enc(v)}`).sort().join("&");
    const pathname = `/${enc(this.#cfg.bucket)}/${key.split("/").map(enc).join("/")}`;
    const request = [method, pathname, query, ...headers.map(([k, v]) => `${k}:${v}`), "", signed, "UNSIGNED-PAYLOAD"].join("\n");
    const text = ["AWS4-HMAC-SHA256", time, scope, createHash("sha256").update(request).digest("hex")].join("\n");
    const signature = hmac(hmac(hmac(hmac(hmac(`AWS4${this.#cfg.secretAccessKey}`, time.slice(0, 8)), "auto"), "s3"), "aws4_request"), text).toString("hex");
    return `${base.origin}${pathname}?${query}&X-Amz-Signature=${signature}`;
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
