import { randomUUID } from "node:crypto";
import type { Logger } from "../../common/logger.js";
import { TAB_TASK_HEADER } from "../browser/tabs.js";
import { MAX_CALL_TIMEOUT_MS } from "./devices.js";
import { unableText, type Capability, type EnvAnswer, type EnvInfo, type EnvTool } from "./catalog.js";
import type { EnvCall, EnvCallRequest, EnvProvider } from "./provider.js";

/**
 * An environment that is started when a task first uses it, belongs to that task alone while it does, and
 * is given back afterwards for the next account (docs/EXEC-ENVS.md, "Environments on demand"): a strong
 * machine for video or speech, say. This is the lending, whatever the machine is; an `EnvDriver` makes and
 * runs the real thing. Nothing in this deployment registers one yet.
 *
 * What it holds to:
 * - One task at a time has an instance. Waiting never happens here: with none free the agent is told so.
 * - Nothing of one task reaches another: an instance is lent again only after the driver wiped it, and one
 *   whose state is not certain (a call cut off, unanswered or still running at the end) is destroyed.
 * - Whoever stops using it loses it: at the end of the task's turn, after `idleMs` without a call, when the
 *   account may no longer use it, and when the control plane stops. What a crash left is destroyed at the start.
 * - A place counts as taken until its instance is known to be gone, so `max` holds even when destroying fails.
 */
export interface EnvDriver {
  /**
   * Start an empty instance under this id (the pool's, so that one half made can still be destroyed by it).
   * It must belong to nobody: no account's files, sign-ins or keys. Once `signal` aborts it should settle soon: its place stays
   * taken until it has, for up to `startMs`.
   */
  create(id: string, signal: AbortSignal): Promise<void>;
  /** One tool call. Files come and go inside the calls (files_push, files_pull). `signal` aborts when the time is up or the instance is taken back. */
  call(id: string, tool: string, args: Record<string, unknown>, signal: AbortSignal): Promise<EnvAnswer>;
  /** Remove everything the last task left: files, processes, memory. Without it no instance is lent twice. */
  wipe?(id: string, signal: AbortSignal): Promise<void>;
  /** Gone when this resolves; an id that does not exist is fine. */
  destroy(id: string): Promise<void>;
  /** The ids of every instance of this pool that exists, those of an earlier control plane included. */
  list(): Promise<string[]>;
}

export interface OnDemandOptions {
  log: Logger;
  driver: EnvDriver;
  /** The environment's id and kind to the agent, e.g. "media:studio" and "media". */
  id: string;
  kind: string;
  name: string;
  /** Only what the driver answers; `files` moves files between the workspace and the instance. */
  capabilities: Capability[];
  /** Tools beyond aio_env's own, e.g. a render's start and status. A call lasts at most `callMs`: longer work is started by one tool and asked after by another. */
  tools?: EnvTool[];
  /** Who may use it, asked at every use. There is no default: sharing is always somebody's decision. */
  allowed: (userId: string) => boolean;
  /** Instances at once, and how many of them one account may hold. */
  max: number;
  perAccount?: number;
  /** A task that has not called for this long gives it back. */
  idleMs?: number;
  /** How long a wiped instance is kept for the next task before it is destroyed; 0 destroys at once. */
  keepMs?: number;
  /** The longest create, wipe and destroy each, and the longest call. */
  startMs?: number;
  callMs?: number;
  sweepMs?: number;
  now?: () => number;
}

interface Lease {
  userId: string;
  task: string;
  calls: number;
  usedAt: number;
  /** A call's outcome is unknown, so its state is too. */
  uncertain: boolean;
  ended: AbortController;
  ready: Promise<void>;
}

interface Slot {
  id: string;
  /** `ending`: not lendable; destroyed, or still to be. */
  state: "leased" | "wiping" | "free" | "ending";
  lease?: Lease;
  /** When it became free, or began to end. */
  since: number;
  /** The driver has not said yet whether it made it. */
  creating?: boolean;
  /** Being destroyed right now. */
  destroying?: Promise<void>;
}

const NOTE = "started when you first use it and yours alone until this turn ends, then wiped for the next user: put inputs there with files_push and copy every result to the workspace with files_pull before you finish";

export class OnDemandEnv implements EnvProvider {
  readonly kinds: readonly string[];
  readonly tools: readonly EnvTool[];
  #o: Required<Omit<OnDemandOptions, "tools">>;
  #log: Logger;
  #slots: Slot[] = [];
  /** Tasks whose instance was taken back for idleness: their next call is told before it starts on an empty one. */
  #lapsed = new Set<string>();
  /** Calls not lent an instance yet; `over` when their task ended meanwhile. */
  #waiting = new Set<{ userId: string; task: string; over: boolean }>();
  #timer: NodeJS.Timeout;
  #swept: Promise<void>;
  /** Whether what already exists has been counted once; nothing is started before. */
  #counted = false;
  #closed = false;

  constructor(opts: OnDemandOptions) {
    this.#o = { perAccount: 1, idleMs: 10 * 60_000, keepMs: 5 * 60_000, startMs: 120_000, callMs: 120_000, sweepMs: 15_000, now: Date.now, ...opts };
    if (!Number.isInteger(this.#o.max) || this.#o.max < 1) throw new Error("an on-demand environment needs room for at least one instance");
    // The executor hangs up on aio_env after that: counting what exists, a start and the call it is for must fit.
    if (2 * this.#o.startMs + this.#o.callMs > MAX_CALL_TIMEOUT_MS) throw new Error("an on-demand environment's start and call take longer than an executor waits");
    this.#log = opts.log.child("envs");
    this.kinds = [opts.kind];
    this.tools = opts.tools ?? [];
    this.#timer = setInterval(() => void this.sweep(), this.#o.sweepMs);
    this.#timer.unref();
    this.#swept = this.sweep();
  }

  snapshot(userId: string): EnvInfo[] {
    return this.#may(userId) ? [this.#info()] : [];
  }

  async call({ userId, caller, tool, args, capability }: EnvCallRequest): Promise<EnvCall> {
    const env = this.#info();
    const refuse = (reason: string, message: string): EnvCall => ({ status: "refused", env, reason, message });
    if (!this.#o.capabilities.includes(capability)) return refuse("unable", unableText(env, capability));
    const header = caller.headers[TAB_TASK_HEADER.toLowerCase()];
    const task = typeof header === "string" ? header : "";
    // Whose turn ends is what gives an instance back, so a call that names no task is lent none.
    if (!task) return refuse("no task", `${env.name} can only be used by a task.`);
    // What an earlier control plane left is counted before anything is started.
    if (!this.#counted) {
      const waiting = { userId, task, over: false };
      this.#waiting.add(waiting);
      await within(this.#o.startMs, async () => { await this.#swept; if (!this.#counted) await this.sweep(); }).catch(() => undefined);
      this.#waiting.delete(waiting);
      if (waiting.over) return refuse("taken back", `${env.name} was not started: this task's turn is over.`);
    }
    if (!this.#may(userId)) return { status: "missing" };
    if (!this.#counted) return refuse("not started", `${env.name} could not be started. Tell the user, or do it another way.`);
    if (this.#lapsed.delete(key(userId, task))) return refuse("lapsed", `${env.name} was given back after ${Math.round(this.#o.idleMs / 60_000)} minutes unused, with everything on it. Call again to start on an empty one, and send the inputs again.`);

    const slot = this.#take(userId, task);
    if (slot === "account") return refuse("busy", `Another of this user's tasks is using ${env.name}; it is free again when that task ends. Go on with something else or tell the user, and do not keep retrying.`);
    if (slot === "full") return refuse("busy", `${env.name} is in use by others right now. Go on with something else, try once more later, or tell the user; do not keep retrying.`);
    const lease = slot.lease!;
    lease.calls += 1;
    try {
      try { await lease.ready; } catch { return refuse("not started", `${env.name} could not be started. Tell the user, or do it another way.`); }
      if (lease.ended.signal.aborted || !this.#may(userId)) return refuse("taken back", `${env.name} was taken back before this was done.`);
      try {
        return { status: "answered", env, answer: await within(this.#o.callMs, (signal) => this.#o.driver.call(slot.id, tool, args, signal), lease.ended.signal) };
      } catch (err) {
        lease.uncertain = true;
        this.#log.warn("on-demand call failed", { env: env.id, instance: slot.id, tool, error: text(err) });
        if (lease.ended.signal.aborted) return refuse("taken back", `${env.name} was taken back while this was being done; what was on it is gone.`);
        return refuse("no answer", `${env.name} did not finish this in time or failed; whether it was done is unknown: check before trying again.`);
      }
    } finally {
      lease.calls -= 1;
      lease.usedAt = this.#o.now();
    }
  }

  async finish(userId: string, task: string): Promise<void> {
    this.#lapsed.delete(key(userId, task));
    for (const w of this.#waiting) if (w.userId === userId && w.task === task) w.over = true;
    await Promise.all(this.#slots.filter((s) => s.lease?.userId === userId && s.lease.task === task).map((s) => this.#release(s, "finished")));
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#timer);
    for (const s of this.#slots) s.lease?.ended.abort();
    await Promise.all(this.#slots.map((s) => this.#destroy(s)));
  }

  /** Everything that must not depend on a task ending well; runs on a timer, never twice at once. */
  #sweeping: Promise<void> | null = null;
  sweep(): Promise<void> {
    return this.#sweeping ??= this.#sweep().finally(() => { this.#sweeping = null; });
  }

  async #sweep(): Promise<void> {
    const now = this.#o.now();
    const work: Promise<unknown>[] = [];
    for (const s of [...this.#slots]) {
      const { lease } = s;
      if (lease && !this.#may(lease.userId)) work.push(this.#release(s, "no longer allowed"));
      else if (lease && !lease.calls && now - lease.usedAt >= this.#o.idleMs) {
        this.#lapsed.add(key(lease.userId, lease.task));
        work.push(this.#release(s, "idle"));
      } else if (s.state === "free" && now - s.since >= this.#o.keepMs) work.push(this.#destroy(s));
      else if (s.state === "ending") work.push(this.#destroy(s));
    }
    // Instances nobody here knows: a crash's, or one whose start was given up and finished later.
    try {
      const existing = await within(this.#o.startMs, () => this.#o.driver.list());
      this.#counted = true;
      for (const id of existing) {
        if (this.#slots.some((s) => s.id === id)) continue;
        this.#log.warn("stray on-demand instance destroyed", { env: this.#o.id, instance: id });
        const stray: Slot = { id, state: "ending", since: now };
        this.#slots.push(stray);
        work.push(this.#destroy(stray));
      }
    } catch (err) { this.#log.warn("on-demand instances not listed", { env: this.#o.id, error: text(err) }); }
    await Promise.all(work);
  }

  /** Asked at every use; one that cannot be answered is a no. */
  #may(userId: string): boolean {
    try { return !this.#closed && this.#o.allowed(userId); } catch (err) {
      this.#log.warn("on-demand permission not read", { env: this.#o.id, error: text(err) });
      return false;
    }
  }

  /** The task's own instance, a free one, or a new one. No await in here: two calls cannot take the same place. */
  #take(userId: string, task: string): Slot | "account" | "full" {
    const held = this.#slots.filter((s) => s.lease?.userId === userId);
    const own = held.find((s) => s.lease!.task === task);
    if (own) return own;
    if (held.length >= this.#o.perAccount) return "account";
    const now = this.#o.now();
    let slot = this.#slots.find((s) => s.state === "free");
    if (!slot && this.#slots.length >= this.#o.max) return "full";
    const ended = new AbortController();
    const fresh = !slot;
    if (!slot) this.#slots.push(slot = { id: `env-${randomUUID()}`, state: "leased", since: now });
    const { id } = slot;
    const taken = slot;
    const create = async (signal: AbortSignal) => {
      taken.creating = true;
      try { await this.#o.driver.create(id, signal); } finally {
        taken.creating = false;
        // Given up meanwhile: what came of it goes too.
        if (taken.state === "ending") void this.#destroy(taken);
      }
    };
    const ready = fresh ? within(this.#o.startMs, create, ended.signal) : Promise.resolve();
    slot.state = "leased";
    slot.lease = { userId, task, calls: 0, usedAt: now, uncertain: false, ended, ready };
    ready.then(() => this.#log.info("on-demand environment lent", { env: this.#o.id, instance: id, userId, fresh }), (err) => {
      this.#log.warn("on-demand environment not started", { env: this.#o.id, instance: id, error: text(err) });
      taken.lease = undefined;
      void this.#destroy(taken);
    });
    return taken;
  }

  /** Take it back: wiped for the next task when its state is certain, destroyed otherwise. */
  async #release(slot: Slot, why: string): Promise<void> {
    const lease = slot.lease;
    if (!lease) return;
    slot.lease = undefined;
    const certain = !lease.uncertain && !lease.calls;
    lease.ended.abort();
    this.#log.info("on-demand environment given back", { env: this.#o.id, instance: slot.id, userId: lease.userId, why, certain });
    const { wipe } = this.#o.driver;
    if (!certain || !wipe || this.#o.keepMs <= 0 || this.#closed) return this.#destroy(slot);
    slot.state = "wiping";
    try {
      await within(this.#o.startMs, (signal) => wipe.call(this.#o.driver, slot.id, signal));
    } catch (err) {
      this.#log.warn("on-demand instance not wiped", { env: this.#o.id, instance: slot.id, error: text(err) });
      return this.#destroy(slot);
    }
    if (slot.state !== "wiping") return;
    slot.state = "free";
    slot.since = this.#o.now();
  }

  /** Its place is free only once it is known to be gone; until then the sweep tries again. */
  #destroy(slot: Slot): Promise<void> {
    if (slot.state !== "ending") { slot.state = "ending"; slot.since = this.#o.now(); }
    return slot.destroying ??= this.#end(slot)
      .catch((err) => this.#log.warn("on-demand instance not destroyed", { env: this.#o.id, instance: slot.id, error: text(err) }))
      .finally(() => { slot.destroying = undefined; });
  }

  async #end(slot: Slot): Promise<void> {
    for (;;) {
      // Destroying what is still being made proves nothing: it may appear afterwards.
      const early = slot.creating;
      await within(this.#o.startMs, () => this.#o.driver.destroy(slot.id));
      if (!early) break;
      if (slot.creating) {
        if (this.#o.now() - slot.since < this.#o.startMs) return;
        // A driver that never answers must not hold the place for ever; if it does make one after all, the sweep finds it.
        break;
      }
    }
    this.#slots = this.#slots.filter((s) => s !== slot);
  }

  #info(): EnvInfo {
    return { id: this.#o.id, kind: this.#o.kind, name: this.#o.name, online: true, foreground: false, capabilities: [...this.#o.capabilities], note: NOTE, shared: true };
  }
}

const key = (userId: string, task: string) => `${userId}\u0000${task}`;
const text = (err: unknown) => err instanceof Error ? err.message : String(err);

/** `act`, given up after `ms` or when `outer` aborts, even if it never answers. */
async function within<T>(ms: number, act: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal): Promise<T> {
  const signal = AbortSignal.any([AbortSignal.timeout(ms), ...(outer ? [outer] : [])]);
  signal.throwIfAborted();
  let stop!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => { stop = () => reject(new Error(outer?.aborted ? "taken back" : "timed out")); });
  signal.addEventListener("abort", stop, { once: true });
  try { return await Promise.race([act(signal), stopped]); } finally { signal.removeEventListener("abort", stop); }
}
