import type { Logger } from "../../common/logger.js";
import { ENV_TOOLS, type EnvInfo, type EnvTool } from "./catalog.js";
import type { EnvCall, EnvCaller, EnvProvider } from "./provider.js";

/**
 * Every execution environment of every account (docs/EXEC-ENVS.md), whatever provides it: lists them,
 * and takes each call to the provider that lists the environment for that account. What an account may
 * use is exactly what its listing says at that moment, so an id from elsewhere is simply not there.
 */
export class EnvRegistry {
  #log: Logger;
  #providers: EnvProvider[] = [];
  #tools = new Map<string, EnvTool>(ENV_TOOLS.map((t) => [t.name, t]));

  constructor(log: Logger, providers: EnvProvider[]) {
    this.#log = log.child("envs");
    for (const provider of providers) this.#add(provider);
  }

  /** Before the gateway serves: the tools are fixed from then on. */
  #add(provider: EnvProvider): void {
    for (const kind of provider.kinds) {
      if (!/^[a-z][a-z0-9-]*$/.test(kind)) throw new Error(`invalid environment kind ${kind}`);
      if (this.#providers.some((p) => p.kinds.includes(kind))) throw new Error(`environment kind ${kind} is provided twice`);
    }
    for (const tool of provider.tools ?? []) {
      if (!tool.capability) throw new Error(`environment tool ${tool.name} names no capability`);
      if (this.#tools.has(tool.name)) throw new Error(`environment tool ${tool.name} is declared twice`);
      this.#tools.set(tool.name, tool);
    }
    this.#providers.push(provider);
  }

  /** aio_env's tools: its own, then what the providers add. */
  tools(): EnvTool[] {
    return [...this.#tools.values()];
  }

  tool(name: string): EnvTool | undefined {
    return this.#tools.get(name);
  }

  /** The account's environments, once those still being read are known. */
  async list(userId: string): Promise<EnvInfo[]> {
    await this.#each("environments not read", (p) => p.settle?.(userId));
    return this.snapshot(userId);
  }

  /** The same, as known right now: for the brief at the start of a turn. */
  snapshot(userId: string): EnvInfo[] {
    return this.#providers.flatMap((p) => this.#of(p, userId));
  }

  /** One provider failing never hides the others' environments. */
  #of(provider: EnvProvider, userId: string): EnvInfo[] {
    try { return provider.snapshot(userId); } catch (err) {
      this.#log.warn("environments not listed", { kinds: provider.kinds, error: err instanceof Error ? err.message : String(err) });
      return [];
    }
  }

  /** One aio_env call for the account, to the environment named. */
  async call(userId: string, caller: EnvCaller, envId: string, tool: string, args: Record<string, unknown>): Promise<EnvCall> {
    const capability = this.#tools.get(tool)?.capability;
    if (!capability) return { status: "missing" };
    const find = () => this.#providers.find((p) => this.#of(p, userId).some((e) => e.id === envId));
    let provider = find();
    // Wait only for what this environment depends on; one not known yet may be among those still being read.
    if (provider) await provider.settle?.(userId);
    else { await this.list(userId); provider = find(); }
    return provider ? provider.call({ userId, caller, envId, tool, args, capability }) : { status: "missing" };
  }

  /** A task's turn is over (AgentManager): whatever it held is given back. Never fails the turn. */
  async finish(userId: string, task: string): Promise<void> {
    await this.#each("environment not given back", (p) => p.finish?.(userId, task));
  }

  async close(): Promise<void> {
    await this.#each("environments not closed", (p) => p.close?.());
  }

  async #each(failure: string, act: (provider: EnvProvider) => Promise<void> | undefined): Promise<void> {
    await Promise.all(this.#providers.map(async (p) => {
      try { await act(p); } catch (err) { this.#log.warn(failure, { kinds: p.kinds, error: err instanceof Error ? err.message : String(err) }); }
    }));
  }
}
