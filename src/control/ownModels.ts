import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { audit, getMeta, setMeta, type Db } from "./db.js";
import { randomId } from "./auth/passwords.js";
import { bridgeModelSpec } from "./bridgeModel.js";
import { CLAUDE_EFFORTS, CLAUDE_MODELS } from "./claudeCode.js";
import { t } from "./i18n/index.js";

/**
 * A member's own model provider keys (BYOK, docs/FEATURES.md 15a): an OpenAI API key runs its tasks on
 * Codex, an Anthropic one on Claude Code, billed to the member instead of the platform.
 *
 * Keys live in the central database, encrypted (AES-256-GCM) with a key in a 0600 file beside it. They
 * leave this module only toward the provider: when checked on saving, and when the member gateway adds
 * them to a request on the host. No sandbox, response or log ever carries one.
 */
export const OWN_PROVIDERS = ["openai", "anthropic"] as const;
export type OwnProvider = (typeof OWN_PROVIDERS)[number];
/** What an account chose to run on. `keyId` changes with every key saved, so a thread is never carried from one key to another. */
export interface OwnModel { provider: OwnProvider; model: string; effort: string | null; keyId: string }
export interface OwnModelOption { id: string; name: string; efforts: string[] }

const EFFORTS = ["low", "medium", "high", "xhigh"];
const GPT_MODELS = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.1-terra"];
const CHECK_TIMEOUT_MS = 15_000;
/** Tried in this order when a key is first used. */
const DEFAULT_MODEL: Record<OwnProvider, string> = { openai: "gpt-6.2-sol", anthropic: "claude-sonnet-5-5" };

export const isOwnProvider = (v: unknown): v is OwnProvider => OWN_PROVIDERS.includes(v as OwnProvider);

/** The models offered on a provider, before narrowing them to what a key can reach. */
function offered(provider: OwnProvider): OwnModelOption[] {
  return provider === "openai"
    ? GPT_MODELS.map((id) => ({ id, name: bridgeModelSpec(id).displayName, efforts: EFFORTS }))
    : CLAUDE_MODELS.map((m) => ({ id: m.id, name: m.name, efforts: EFFORTS.filter((e) => CLAUDE_EFFORTS.includes(e)) }));
}

export class OwnModelError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

interface Row { id: string; user_id: string; provider: OwnProvider; secret: string; hint: string; models_json: string | null; updated_at: number }

export class OwnModels {
  readonly #db: Db;
  readonly #keyFile: string;
  readonly #endpoints: Record<OwnProvider, string>;
  #key: Buffer | null = null;

  constructor(db: Db, dataDir: string, endpoints: Record<OwnProvider, string> = { openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com" }) {
    this.#db = db;
    this.#keyFile = path.join(dataDir, "model-keys-key");
    this.#endpoints = endpoints;
  }

  endpoint(provider: OwnProvider): string { return this.#endpoints[provider]; }

  #loadKey(): Buffer {
    if (this.#key) return this.#key;
    let hex: string;
    try { hex = fs.readFileSync(this.#keyFile, "utf8").trim(); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      hex = randomBytes(32).toString("hex");
      fs.writeFileSync(this.#keyFile, `${hex}\n`, { mode: 0o600, flag: "wx" });
    }
    const key = Buffer.from(hex, "hex");
    if (key.length !== 32) throw new Error("the model key file is damaged");
    return (this.#key = key);
  }

  /** The row's id, account and provider are bound into the ciphertext: a secret moved to another row does not open. */
  #seal(aad: string, value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#loadKey(), iv);
    cipher.setAAD(Buffer.from(aad));
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), body.toString("base64")].join(":");
  }

  #open(aad: string, sealed: string): string | null {
    const [version, iv, tag, body] = sealed.split(":");
    if (version !== "v1" || !iv || !tag || !body) return null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.#loadKey(), Buffer.from(iv, "base64"));
      decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(Buffer.from(tag, "base64"));
      return Buffer.concat([decipher.update(Buffer.from(body, "base64")), decipher.final()]).toString("utf8");
    } catch { return null; }
  }

  #row(userId: string, provider: OwnProvider): Row | null {
    return (this.#db.prepare("SELECT * FROM model_keys WHERE user_id = ? AND provider = ?").get(userId, provider) as unknown as Row | undefined) ?? null;
  }

  #options(row: Row): OwnModelOption[] {
    const reachable = row.models_json ? (JSON.parse(row.models_json) as string[]) : null;
    return offered(row.provider).filter((m) => !reachable || reachable.includes(m.id));
  }

  #choice(userId: string): { provider: OwnProvider; model: string; effort: string | null } | null {
    try {
      const v = JSON.parse(getMeta(this.#db, `own_model:${userId}`) ?? "null") as { provider?: unknown; model?: unknown; effort?: unknown } | null;
      return v && isOwnProvider(v.provider) && typeof v.model === "string" ? { provider: v.provider, model: v.model, effort: typeof v.effort === "string" ? v.effort : null } : null;
    } catch { return null; }
  }

  /** What the account runs on when it chose its own key; null while it runs on the platform's assignment. */
  active(userId: string): OwnModel | null {
    const choice = this.#choice(userId);
    const row = choice && this.#row(userId, choice.provider);
    return choice && row ? { ...choice, keyId: row.id } : null;
  }

  /**
   * The key for a request on `provider`, only while the account runs on it. Undefined: the account does not.
   * Null: it does but the key cannot be read, which must fail rather than fall back to the platform's login.
   */
  credential(userId: string, provider: OwnProvider): string | null | undefined {
    if (this.active(userId)?.provider !== provider) return undefined;
    const row = this.#row(userId, provider)!;
    return this.#open(`${row.id}:${userId}:${provider}`, row.secret);
  }

  view(userId: string) {
    const active = this.active(userId);
    return {
      choice: active && { provider: active.provider, model: active.model, effort: active.effort },
      keys: Object.fromEntries(OWN_PROVIDERS.map((p) => {
        const row = this.#row(userId, p);
        return [p, row && { hint: row.hint, updatedAt: row.updated_at, models: this.#options(row) }];
      })) as Record<OwnProvider, { hint: string; updatedAt: number; models: OwnModelOption[] } | null>,
    };
  }

  /** Ask the provider whether the key works, and which models it reaches (null when the key may not list them). Nothing is billed. */
  async check(provider: OwnProvider, input: unknown): Promise<{ key: string; models: string[] | null }> {
    const words = t().http.modelKeys;
    const key = typeof input === "string" ? input.trim() : "";
    // A subscription login (sk-ant-oat…) is not an API key, and Anthropic does not allow products to take one.
    if (!(provider === "openai" ? /^sk-(?!ant-)[\w-]{16,500}$/ : /^sk-ant-(?!oat)[\w-]{16,500}$/).test(key)) throw new OwnModelError("bad_key", words.badFormat[provider]);
    let res: Response;
    let listed: Array<{ id?: unknown }> | undefined;
    try {
      const base = this.#endpoints[provider];
      res = await fetch(provider === "openai" ? `${base}/models` : `${base}/v1/models?limit=1000`, {
        headers: provider === "openai" ? { authorization: `Bearer ${key}` } : { "x-api-key": key, "anthropic-version": "2023-06-01" },
        redirect: "error", signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      if (res.ok) listed = ((await res.json()) as { data?: Array<{ id?: unknown }> }).data;
    } catch { throw new OwnModelError("provider_unreachable", words.unreachable, 502); }
    if (res.status === 401) throw new OwnModelError("key_rejected", words.rejected);
    // A restricted key may be allowed to run models but not to list them.
    if (res.status === 403) return { key, models: null };
    if (!res.ok || !Array.isArray(listed)) throw new OwnModelError("provider_unreachable", words.unreachable, 502);
    const ids = listed.map((m) => m.id);
    const models = offered(provider).map((m) => m.id).filter((id) => ids.includes(id));
    if (!models.length) throw new OwnModelError("no_models", words.noModels);
    return { key, models };
  }

  /** Keep a checked key. Replacing the one in use keeps the choice when the new key reaches its model. */
  save(userId: string, provider: OwnProvider, checked: { key: string; models: string[] | null }): void {
    const id = randomId("mkey");
    this.#db.prepare(`INSERT INTO model_keys (id, user_id, provider, secret, hint, models_json, updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(user_id, provider) DO UPDATE SET id = excluded.id, secret = excluded.secret, hint = excluded.hint, models_json = excluded.models_json, updated_at = excluded.updated_at`)
      .run(id, userId, provider, this.#seal(`${id}:${userId}:${provider}`, checked.key), checked.key.slice(-4), checked.models && JSON.stringify(checked.models), Date.now());
    const choice = this.#choice(userId);
    if (choice?.provider === provider && checked.models && !checked.models.includes(choice.model)) {
      setMeta(this.#db, `own_model:${userId}`, JSON.stringify({ provider, model: checked.models.includes(DEFAULT_MODEL[provider]) ? DEFAULT_MODEL[provider] : checked.models[0], effort: choice.effort }));
    }
    audit(this.#db, "model_key_saved", `${userId} ${provider}`);
  }

  /** Forget a key; an account that ran on it goes back to the platform's assignment. */
  remove(userId: string, provider: OwnProvider): void {
    if (this.#choice(userId)?.provider === provider) this.choose(userId, null);
    this.#db.prepare("DELETE FROM model_keys WHERE user_id = ? AND provider = ?").run(userId, provider);
    audit(this.#db, "model_key_removed", `${userId} ${provider}`);
  }

  /** The choice a request asks for, checked against the saved key; `provider: null` is the platform. */
  parseChoice(userId: string, input: unknown): { provider: OwnProvider; model: string; effort: string | null } | null {
    const words = t().http.modelKeys;
    const v = (input ?? {}) as { provider?: unknown; model?: unknown; effort?: unknown };
    if (v.provider === null) return null;
    const row = isOwnProvider(v.provider) ? this.#row(userId, v.provider) : null;
    if (!row) throw new OwnModelError("no_key", words.noKey);
    const model = this.#options(row).find((m) => m.id === v.model);
    if (!model) throw new OwnModelError("bad_model", words.badModel);
    const effort = v.effort ?? null;
    if (effort !== null && !(typeof effort === "string" && model.efforts.includes(effort))) throw new OwnModelError("bad_effort", words.badEffort);
    return { provider: row.provider, model: model.id, effort };
  }

  choose(userId: string, choice: { provider: OwnProvider; model: string; effort: string | null } | null): void {
    if (choice) setMeta(this.#db, `own_model:${userId}`, JSON.stringify(choice));
    else this.#db.prepare("DELETE FROM meta WHERE key = ?").run(`own_model:${userId}`);
    audit(this.#db, "own_model_chosen", `${userId} ${choice ? `${choice.provider} ${choice.model} ${choice.effort ?? "auto"}` : "platform"}`);
  }
}
