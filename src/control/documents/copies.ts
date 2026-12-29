import { createHash } from "node:crypto";
import type { Logger } from "../../common/logger.js";
import type { ObjectStore } from "../objects.js";
import type { SandboxContainer } from "../sandbox/container.js";

/** What a copy is made from: the file as `stat` in the sandbox found it. */
export interface CopySource { realPath: string; size: number; mtimeToken: string }
/** `fit`: the smaller picture a message shows; `whole`: the file as it is. */
export type CopyForm = "fit" | "whole";

/** Larger files keep streaming from the sandbox. */
const MAX_COPY_BYTES = 200 * 1024 * 1024;
/** Copies expire from the bucket after 7 days; within this time one is taken to be there without asking. */
const KNOWN_MS = 24 * 3600_000;

/**
 * Runs in the account's sandbox: sends one file to its signed link. A picture asked for as `fit` is made smaller
 * first; prints "whole" and sends nothing when the picture is to be shown as it is. A picture goes up under the
 * type its bytes have, whatever its name says, and one that is no picture not at all.
 */
const pushScript = (fitBody: string) => `import http.client, io, os, sys
from urllib.parse import urlsplit
path, form, mime, url = sys.argv[1:5]
if mime.startswith("image/"):
    from PIL import Image, ImageOps
    try:
        if form == "fit":
${fitBody.replace(/^(?=.)/gm, "            ")}
        else:
            with Image.open(path) as img:
                mime = Image.MIME.get(img.format, "")
    except Exception as e:
        sys.stderr.write(type(e).__name__)
        sys.exit(2)
    if mime not in ("image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"):
        sys.stderr.write("not a picture browsers show")
        sys.exit(2)
if form == "fit":
    if animated or out.tell() >= os.path.getsize(path) * 0.8:
        print("whole")
        sys.exit(0)
    size = out.tell()
    out.seek(0)
else:
    out = open(path, "rb")
    size = os.fstat(out.fileno()).st_size
to = urlsplit(url)
conn = (http.client.HTTPSConnection if to.scheme == "https" else http.client.HTTPConnection)(to.netloc, timeout=30)
conn.request("PUT", to.path + "?" + to.query, body=out, headers={"content-type": mime, "content-length": str(size)})
status = conn.getresponse().status
if status != 200:
    sys.stderr.write("status %d" % status)
    sys.exit(3)
print("sent " + mime)
`;

/**
 * Copies of an account's workspace files in object storage, so they reach a browser from a nearby Cloudflare
 * location instead of through the sandbox, the control plane and the tunnel. The workspace stays the only real
 * place of a file: a copy is named by the file's version, made when a reply is ready or on first use, and expires.
 */
export class FileCopies {
  readonly #store: ObjectStore;
  readonly #folder: string;
  readonly #script: string;
  readonly #known = new Map<string, { type: string | null; at: number }>();
  readonly #making = new Map<string, Promise<string | null>>();

  constructor(store: ObjectStore, userId: string, private readonly container: SandboxContainer, private readonly log: Logger, fitBody: string) {
    this.#store = store;
    this.#folder = store.folder(userId);
    this.#script = pushScript(fitBody);
  }

  #key(file: CopySource, form: CopyForm): string {
    return `f/${this.#folder}/${createHash("sha256").update(`${file.realPath}\0${file.size}\0${file.mtimeToken}\0${form}`).digest("hex").slice(0, 40)}`;
  }

  /** A short-lived link to the copy if it is already there, else null. */
  async find(file: CopySource, form: CopyForm, as: { type?: string; download?: string } = {}): Promise<string | null> {
    const key = this.#key(file, form);
    const kept = this.#known.get(key);
    let type = kept && Date.now() - kept.at < KNOWN_MS ? kept.type : undefined;
    if (type === undefined) {
      type = await this.#store.head(key);
      if (type) this.#remember(key, type);
    }
    if (!type) return null;
    return this.#store.sign("GET", key, 6 * 3600, { query: {
      "response-content-type": as.type ?? type,
      "response-cache-control": "private, max-age=21600",
      "response-content-disposition": as.download === undefined ? "inline" : `attachment; filename*=UTF-8''${encodeURIComponent(as.download)}`,
    } });
  }

  /**
   * Make the copy unless it is there; what it was made as ("whole" for a picture that needs no smaller copy),
   * null when it could not be. Asked twice at once, it is made once.
   */
  async make(file: CopySource, form: CopyForm, type: string): Promise<CopyForm | null> {
    if (file.size === 0 || file.size > MAX_COPY_BYTES) return null;
    const key = this.#key(file, form);
    const kept = this.#known.get(key);
    if (kept && Date.now() - kept.at < KNOWN_MS) return kept.type ? form : "whole";
    let making = this.#making.get(key);
    if (!making) {
      making = this.#push(key, file, form, type).finally(() => this.#making.delete(key));
      this.#making.set(key, making);
    }
    return await making as CopyForm | null;
  }

  async #push(key: string, file: CopySource, form: CopyForm, type: string): Promise<CopyForm | null> {
    const there = await this.#store.head(key);
    if (there) { this.#remember(key, there); return form; }
    const mime = form === "fit" ? "image/webp" : type;
    const url = this.#store.sign("PUT", key, 600);
    const done = await this.container.execInSandbox(["python3", "-c", this.#script, file.realPath, form, mime, url], { timeoutMs: 5 * 60_000 });
    const said = done.code === 0 ? done.stdout.trim() : "";
    if (said.startsWith("sent ")) { this.#remember(key, said.slice(5)); return form; }
    // Remembered too: the smaller copy is not worth making for this version.
    if (said === "whole") { this.#remember(key, null); return "whole"; }
    this.log.warn("file copy not made", { form, bytes: file.size, reason: done.stderr.trim().split("\n").at(-1)?.slice(0, 80) });
    return null;
  }

  #remember(key: string, type: string | null): void {
    this.#known.delete(key);
    this.#known.set(key, { type, at: Date.now() });
    if (this.#known.size > 5000) this.#known.delete(this.#known.keys().next().value!);
  }
}
